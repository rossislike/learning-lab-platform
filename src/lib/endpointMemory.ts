// Which session endpoint hosts gave this browser a cookie (ADR 0004), and for
// which account.
//
// The cookies are HttpOnly and host-only, so the app cannot see or clear them.
// Remembering the hosts lets a sign-out (or an account switch) revoke each
// grant through the gateway's logout endpoint, even after a reload; otherwise
// the next person on this browser could still open the previous learner's
// workspace.
//
// No imports, so `node --test` can load it (src/lib/endpointMemory.test.mjs).

const KEY = "llp.endpoints";
/** Longer than any session can live, so a dead host is neither kept nor retried forever. */
const MAX_AGE_MS = 24 * 3600_000;
const RETRY_MS = 30_000;

type Store = Pick<Storage, "getItem" | "setItem" | "removeItem">;
/** `owner` is missing in local mode, which has no accounts. */
type Entry = { url: string; at: number; owner?: string };

type Options = {
  /** A function: where storage is blocked, reading `localStorage` itself throws. */
  storage: () => Store;
  /** Revokes this browser's grant on a host; true only once the revocation is confirmed. */
  logout: (url: string) => Promise<boolean>;
  now?: () => number;
  schedule?: (run: () => void) => void;
};

export function createEndpointMemory({
  storage,
  logout,
  now = Date.now,
  schedule = (run) => void setTimeout(run, RETRY_MS),
}: Options) {
  /** The signed-in account, null when signed out, undefined before Clerk loaded and in local mode. */
  let owner: string | null | undefined;
  /** What storage could not take (blocked or full): remembered for this page only. */
  let unsaved: Entry[] | null = null;
  const opening = new Set<string>();
  let retryScheduled = false;

  function stored(): Entry[] {
    if (unsaved) return unsaved;
    try {
      const parsed: unknown = JSON.parse(storage().getItem(KEY) ?? "[]");
      if (!Array.isArray(parsed)) return [];
      return parsed.filter(
        (entry): entry is Entry => typeof entry?.url === "string" && typeof entry?.at === "number"
      );
    } catch {
      return [];
    }
  }

  function read() {
    return stored().filter((entry) => now() - entry.at <= MAX_AGE_MS);
  }

  function write(entries: Entry[]) {
    try {
      if (entries.length > 0) storage().setItem(KEY, JSON.stringify(entries));
      else storage().removeItem(KEY);
      unsaved = null;
    } catch {
      unsaved = entries;
    }
  }

  function remember(urls: string[], grantee: string | undefined) {
    const at = now();
    write([...read().filter((entry) => !urls.includes(entry.url)), ...urls.map((url) => ({ url, at, owner: grantee }))]);
  }

  function forget(urls: string[]) {
    write(read().filter((entry) => !urls.includes(entry.url)));
  }

  /** Revokes the grants of everyone but the current owner; one that is not confirmed stays remembered and is retried. */
  async function revokeOthers() {
    const others = read().filter((entry) => entry.owner !== owner);
    const confirmed = await Promise.all(others.map((entry) => logout(entry.url)));
    // A host being opened may still get its cookie after this logout.
    const done = others.filter((entry, index) => confirmed[index] && !opening.has(entry.url));
    if (done.length > 0) {
      // By time as well: the host may have been granted again meanwhile.
      write(read().filter((entry) => !done.some(({ url, at }) => entry.url === url && entry.at === at)));
    }
    if (confirmed.includes(false) && !retryScheduled) {
      retryScheduled = true;
      schedule(() => {
        retryScheduled = false;
        void revokeOthers();
      });
    }
  }

  return {
    forget,

    /** The account now using this browser (null: signed out). Everyone else's grants are revoked. */
    async setOwner(next: string | null) {
      owner = next;
      await revokeOthers();
    },

    /**
     * Runs `open`, which may obtain cookies for `urls`, and revokes them again
     * if the learner signed out before it finished. `open` should check
     * `isCurrent` before it exchanges a code.
     */
    async whileOpening<T>(urls: string[], open: (isCurrent: () => boolean) => Promise<T>) {
      if (owner === null) throw new Error("You are signed out.");
      const grantee = owner;
      const isCurrent = () => owner === grantee;
      // Before, in case the page goes away; after, in case another tab signed
      // out and forgot the host before its cookie arrived.
      remember(urls, grantee);
      urls.forEach((url) => opening.add(url));
      try {
        return await open(isCurrent);
      } finally {
        urls.forEach((url) => opening.delete(url));
        remember(urls, grantee);
        if (!isCurrent()) void revokeOthers();
      }
    },
  };
}
