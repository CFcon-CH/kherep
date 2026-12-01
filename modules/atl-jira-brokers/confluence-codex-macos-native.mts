// Fixed native bridge compiled from stdin at explicit consent. One process
// owns the lock and synchronous Keychain operations for the entire transaction.
export const MACOS_CODEX_NATIVE = String.raw`
#include <CoreServices/CoreServices.h>
#include <Security/Security.h>
#include <arpa/inet.h>
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <poll.h>
#include <pwd.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/file.h>
#include <sys/resource.h>
#include <sys/stat.h>
#include <time.h>
#include <unistd.h>
#define MAX_BYTES (96u * 1024u)
#define LOCK_WAIT_MS 2000
#define COMMAND_WAIT_MS 35000
#define REPLY_WAIT_MS 8000
#define SERVICE "org.kherep.semantic.terra"
#define ACCOUNT "connection-v1"
#define AUTHORIZE_URL "https://auth.openai.com/api/accounts/authorize?"
static unsigned char payload[MAX_BYTES];

static void wipe(void *bytes, size_t length) {
  volatile unsigned char *p = bytes;
  while (length--) *p++ = 0;
}

static uint64_t milliseconds(void) {
  return clock_gettime_nsec_np(CLOCK_MONOTONIC) / 1000000;
}

static int pipe_ready(int fd, short events, uint64_t deadline) {
  struct pollfd request = { .fd = fd, .events = events };
  uint64_t now;
  while ((now = milliseconds()) < deadline) {
    int result = poll(&request, 1, (int)(deadline - now));
    if (result < 0 && errno == EINTR) continue;
    return result > 0 && (request.revents & events);
  }
  return 0;
}

static int read_exact(void *buffer, size_t count, uint64_t deadline) {
  unsigned char *p = buffer;
  while (count && pipe_ready(STDIN_FILENO, POLLIN, deadline)) {
    ssize_t n = read(STDIN_FILENO, p, count);
    if (n < 0 && (errno == EINTR || errno == EAGAIN)) continue;
    if (n <= 0) break;
    p += n;
    count -= (size_t)n;
  }
  return count == 0;
}

static int write_exact(const void *buffer, size_t count, uint64_t deadline) {
  const unsigned char *p = buffer;
  while (count && pipe_ready(STDOUT_FILENO, POLLOUT, deadline)) {
    ssize_t n = write(STDOUT_FILENO, p, count);
    if (n < 0 && (errno == EINTR || errno == EAGAIN)) continue;
    if (n <= 0) break;
    p += n;
    count -= (size_t)n;
  }
  return count == 0;
}

static int send_frame(char status, const void *bytes, uint32_t length) {
  uint64_t deadline = milliseconds() + REPLY_WAIT_MS;
  uint32_t network = htonl(length);
  unsigned char header[5] = { (unsigned char)status };
  memcpy(header + 1, &network, sizeof(network));
  return write_exact(header, sizeof(header), deadline) && write_exact(bytes, length, deadline);
}

static int read_frame(uint32_t *length) {
  uint64_t deadline = milliseconds() + COMMAND_WAIT_MS;
  unsigned char header[5];
  uint32_t network;
  if (!read_exact(header, sizeof(header), deadline)) return 0;
  memcpy(&network, header + 1, sizeof(network));
  *length = ntohl(network);
  if (*length > MAX_BYTES || !read_exact(payload, *length, deadline)) return 0;
  return header[0];
}

static int private_dir(const struct stat *st) {
  return S_ISDIR(st->st_mode) && st->st_uid == getuid() && (st->st_mode & 07777) == 0700;
}

static int marker(const struct stat *st) {
  return S_ISREG(st->st_mode) && st->st_uid == getuid() &&
    (st->st_mode & 07777) == 0600 && st->st_nlink == 1 && st->st_size == 0;
}

static int same_marker(int dir, int fd) {
  struct stat opened, named;
  return fstat(fd, &opened) == 0 && marker(&opened) &&
    fstatat(dir, "connection.lock", &named, AT_SYMLINK_NOFOLLOW) == 0 && marker(&named) &&
    opened.st_dev == named.st_dev && opened.st_ino == named.st_ino;
}

static char acquire(int dir, int fd) {
  uint64_t deadline = milliseconds() + LOCK_WAIT_MS;
  struct pollfd input = { .fd = STDIN_FILENO, .events = POLLIN };
  while (milliseconds() < deadline) {
    // An abandoned wait must not proceed to the Keychain.
    if (poll(&input, 1, 0) != 0) return 'E';
    if (flock(fd, LOCK_EX | LOCK_NB) == 0) return same_marker(dir, fd) ? 'K' : 'E';
    if (errno != EWOULDBLOCK && errno != EINTR) return 'E';
    uint64_t now = milliseconds();
    if (now >= deadline) break;
    int remaining = (int)(deadline - now);
    if (poll(&input, 1, remaining < 25 ? remaining : 25) != 0) return 'E';
  }
  return 'B';
}

static OSStatus read_item(SecKeychainRef keychain, UInt32 *length, void **bytes, SecKeychainItemRef *item) {
  return SecKeychainFindGenericPassword(keychain, sizeof(SERVICE) - 1, SERVICE,
    sizeof(ACCOUNT) - 1, ACCOUNT, length, bytes, item);
}

static void free_item(UInt32 length, void *bytes, SecKeychainItemRef item) {
  if (bytes) {
    wipe(bytes, length);
    SecKeychainItemFreeContent(NULL, bytes);
  }
  if (item) CFRelease(item);
}

static int load(SecKeychainRef keychain) {
  UInt32 length = 0;
  void *bytes = NULL;
  OSStatus status = read_item(keychain, &length, &bytes, NULL);
  int sent;
  if (status == errSecItemNotFound) sent = send_frame('M', NULL, 0);
  else if (status == errSecSuccess && bytes && length && length <= MAX_BYTES) sent = send_frame('O', bytes, length);
  else sent = send_frame('E', NULL, 0);
  free_item(length, bytes, NULL);
  return sent;
}

static int save(SecKeychainRef keychain, uint32_t length) {
  UInt32 previous = 0;
  void *bytes = NULL;
  SecKeychainItemRef item = NULL;
  // Authenticate the existing item before updating it and keep its ACL intact.
  OSStatus status = read_item(keychain, &previous, &bytes, &item);
  if (status == errSecSuccess && item && bytes && previous && previous <= MAX_BYTES) {
    status = SecKeychainItemModifyAttributesAndData(item, NULL, length, payload);
  } else if (status == errSecItemNotFound) {
    // The default item ACL trusts the application that creates it: this binary.
    status = SecKeychainAddGenericPassword(keychain, sizeof(SERVICE) - 1, SERVICE,
      sizeof(ACCOUNT) - 1, ACCOUNT, length, payload, NULL);
  } else {
    status = errSecAuthFailed;
  }
  free_item(previous, bytes, item);
  return send_frame(status == errSecSuccess ? 'O' : 'E', NULL, 0);
}

static int open_target(const char *file, SecKeychainRef *keychain) {
  struct stat st;
  char actual[PATH_MAX];
  UInt32 length = sizeof(actual);
  SecKeychainStatus status = 0;
  return lstat(file, &st) == 0 && S_ISREG(st.st_mode) && st.st_uid == getuid() && !(st.st_mode & 0022) &&
    SecKeychainSetUserInteractionAllowed(false) == errSecSuccess &&
    SecKeychainOpen(file, keychain) == errSecSuccess &&
    SecKeychainGetPath(*keychain, &length, actual) == errSecSuccess && strcmp(actual, file) == 0 &&
    SecKeychainGetStatus(*keychain, &status) == errSecSuccess && (status & kSecUnlockStateStatus);
}

static int store(const char *directory, const char *file) {
  SecKeychainRef keychain = NULL;
  struct stat st;
  int dir = open(directory, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
  int fd = -1;
  char ready = 'E';
  if (dir >= 0 && fstat(dir, &st) == 0 && private_dir(&st)) {
    fd = openat(dir, "connection.lock", O_CREAT | O_RDWR | O_NOFOLLOW | O_CLOEXEC | O_NONBLOCK, 0600);
    if (fd >= 0 && same_marker(dir, fd)) ready = acquire(dir, fd);
    if (ready == 'K' && !open_target(file, &keychain)) ready = 'E';
  }
  if (send_frame(ready, NULL, 0) && ready == 'K') {
    uint32_t length;
    int op;
    while ((op = read_frame(&length)) != 0) {
      if (!same_marker(dir, fd)) break;
      int sent = 0;
      if (op == 'L' && !length) sent = load(keychain);
      else if (op == 'S' && length) sent = save(keychain, length);
      wipe(payload, sizeof(payload));
      if (!sent) break;
    }
  }
  if (keychain) CFRelease(keychain);
  if (fd >= 0) close(fd);
  if (dir >= 0) close(dir);
  return ready == 'K' ? 0 : 1;
}

static int browser(void) {
  uint32_t length;
  if (!send_frame('K', NULL, 0) || read_frame(&length) != 'U' || length <= sizeof(AUTHORIZE_URL) - 1 ||
      length > 8192 || memcmp(payload, AUTHORIZE_URL, sizeof(AUTHORIZE_URL) - 1) != 0 || memchr(payload, 0, length))
    return 1;
  CFURLRef url = CFURLCreateWithBytes(NULL, payload, length, kCFStringEncodingUTF8, NULL);
  OSStatus status = url ? LSOpenCFURLRef(url, NULL) : paramErr;
  wipe(payload, sizeof(payload));
  if (url) CFRelease(url);
  return send_frame(status == noErr ? 'O' : 'E', NULL, 0) && status == noErr ? 0 : 1;
}

static int pipe_fd(int fd) {
  struct stat st;
  int flags = fcntl(fd, F_GETFL);
  return flags >= 0 && fstat(fd, &st) == 0 && (S_ISFIFO(st.st_mode) || S_ISSOCK(st.st_mode)) &&
    fcntl(fd, F_SETFL, flags | O_NONBLOCK) == 0;
}

static int prepare_process(void) {
  struct rlimit core = {0, 0};
  signal(SIGPIPE, SIG_IGN);
  umask(077);
  return getuid() == geteuid() && pipe_fd(STDIN_FILENO) && pipe_fd(STDOUT_FILENO) &&
    setrlimit(RLIMIT_CORE, &core) == 0;
}

int main(int argc, const char *argv[]) {
  if (argc != 2 || !prepare_process()) return 1;
  if (strcmp(argv[1], "browser-v1") == 0) return browser();
  if (strcmp(argv[1], "store-v1") != 0) return 1;
  struct passwd *user = getpwuid(getuid());
  char home[PATH_MAX], directory[PATH_MAX], file[PATH_MAX];
  if (!user || !realpath(user->pw_dir, home)) return 1;
  int dir_size = snprintf(directory, sizeof(directory), "%s/.kherep/semantic-terra-macos", home);
  int file_size = snprintf(file, sizeof(file), "%s/Library/Keychains/login.keychain-db", home);
  if (dir_size < 0 || dir_size >= PATH_MAX || file_size < 0 || file_size >= PATH_MAX) return 1;
  return store(directory, file);
}
`;
