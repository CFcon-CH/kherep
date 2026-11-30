import { macosCodexStore } from "../modules/atl-jira-brokers/confluence-codex-macos.mts";

const scratchKeychain = "terra-scratch.keychain-db";

export const nativeFixture = String.raw`
static int scratch(const char *dir, char file[PATH_MAX]) {
  const char *prefix = "/private/tmp/kherep-luna-keychain-";
  char canonical[PATH_MAX];
  struct stat st;
  if (strncmp(dir, prefix, strlen(prefix)) || strlen(dir) != strlen(prefix) + 6 ||
      !realpath(dir, canonical) || strcmp(dir, canonical) || lstat(dir, &st) || !private_dir(&st)) return 0;
  int n = snprintf(file, PATH_MAX, "%s/${scratchKeychain}", dir);
  return n > 0 && n < PATH_MAX;
}

static int keys_equal(CFTypeRef a, CFTypeRef b) {
  return a == b || (a && b && CFEqual(a, b));
}

static int unavailable(OSStatus status) {
  send_frame(status == errSecParam || status == errSecNotAvailable ||
    status == errSecInteractionNotAllowed ? 'N' : 'E', NULL, 0);
  return 1;
}

static int unchanged(OSStatus prior, SecKeychainRef before, CFArrayRef list_before) {
  SecKeychainRef after = NULL;
  CFArrayRef list_after = NULL;
  OSStatus current = SecKeychainCopyDefault(&after);
  int same = SecKeychainCopySearchList(&list_after) == errSecSuccess && prior == current &&
    keys_equal(before, after) && keys_equal(list_before, list_after);
  if (after) CFRelease(after);
  if (list_after) CFRelease(list_after);
  return same;
}

static int initialize(const char *file) {
  SecKeychainRef keychain = NULL, before = NULL;
  CFArrayRef list_before = NULL;
  UInt32 length;
  struct stat st;
  if (lstat(file, &st) == 0 || errno != ENOENT || SecKeychainSetUserInteractionAllowed(false) ||
      !send_frame('K', NULL, 0) || read_frame(&length) != 'P' || !length) return 1;
  OSStatus prior = SecKeychainCopyDefault(&before);
  if (prior != errSecSuccess && prior != errSecNoDefaultKeychain) return unavailable(prior);
  OSStatus listed = SecKeychainCopySearchList(&list_before);
  if (listed != errSecSuccess) return unavailable(listed);
  OSStatus created = SecKeychainCreate(file, length, payload, false, NULL, &keychain);
  wipe(payload, sizeof(payload));
  if (created != errSecSuccess) return unavailable(created);
  char actual[PATH_MAX];
  UInt32 size = sizeof(actual);
  int verified = SecKeychainGetPath(keychain, &size, actual) == errSecSuccess && !strcmp(file, actual) &&
    unchanged(prior, before, list_before);
  int finish = send_frame(verified ? 'O' : 'E', NULL, 0) && read_frame(&length) == 'F' && !length;
  int untouched = unchanged(prior, before, list_before);
  OSStatus removed = SecKeychainDelete(keychain);
  int clean = untouched && !removed && unchanged(prior, before, list_before);
  if (before) CFRelease(before);
  if (list_before) CFRelease(list_before);
  CFRelease(keychain);
  return finish && send_frame(clean ? 'O' : 'E', NULL, 0) && clean ? 0 : 1;
}

static const char *barrier_dir;

// Injected in the test compilation only, immediately before Keychain mutation.
static int before_save(void) {
  if (!barrier_dir) return 1;
  int dir = open(barrier_dir, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
  if (dir < 0) return 0;
  int mark = openat(dir, "at-native-write", O_CREAT | O_EXCL | O_NOFOLLOW | O_WRONLY | O_CLOEXEC, 0600);
  if (mark < 0) { close(dir); return 0; }
  close(mark);
  uint64_t deadline = milliseconds() + 10000;
  struct stat ready;
  while (milliseconds() < deadline) {
    if (!fstatat(dir, "release-native-write", &ready, AT_SYMLINK_NOFOLLOW) && marker(&ready)) {
      close(dir);
      return 1;
    }
    usleep(10000);
  }
  close(dir);
  return 0;
}

int main(int argc, const char *argv[]) {
  char file[PATH_MAX];
  if (argc != 3 || !prepare_process() || !scratch(argv[2], file)) return 1;
  if (!strcmp(argv[1], "fixture-v1")) return initialize(file);
  if (!strcmp(argv[1], "scratch-v1")) return store(argv[2], file);
  if (!strcmp(argv[1], "scratch-barrier-v1")) {
    barrier_dir = argv[2];
    return store(argv[2], file);
  }
  return 1;
}
`;

// Child for the Node crash case. The full save frame is already in the native
// helper when its disposable Node parent is killed.
if (process.send) {
  const [file, directory] = process.argv.slice(2);
  await macosCodexStore({ file, args: ["scratch-barrier-v1", directory] }).transaction(async tx => {
    const state = await tx.load() as { credential: { refreshToken: string } };
    state.credential.refreshToken = "after-parent-crash";
    await tx.save(state);
  });
}
