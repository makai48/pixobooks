/**
 * Person identity - one human, one key, one label.
 *
 * WHY THIS EXISTS
 * ---------------
 * Transaction rows store a *snapshot* of a person's name as free text
 * (`cashier_name`, `created_by_name`, `employee_name`, ...). Over time the same
 * person shows up under several spellings: their short display name
 * ("Sheillah K"), their full name ("Sheillah Kukundakwe"), their email
 * ("sheillahkukunda21@gmail.com"), or a casing/whitespace variant. Grouping by
 * the raw string splits one person into several entries in reports, filters,
 * receipts and staff statistics.
 *
 * The fix is one resolver, used everywhere:
 *   - a row that carries an id resolves to that id (exact, never guessed);
 *   - otherwise the text is matched against the employee register by email,
 *     exact name, token prefix ("Sheillah K" -> "Sheillah Kukundakwe") or the
 *     same tokens in another order ("Kukundakwe Sheillah");
 *   - a match is only accepted when it is UNIQUE - two people named "John K"
 *     are never merged by guesswork;
 *   - the label is always the register's current display name, so renaming a
 *     person once updates every historical row.
 *
 * `AppLayout` loads the directory into the active slot (the same pattern as
 * `setActiveNumberFormat`), and `mappers.ts` resolves name snapshots as rows are
 * read - so every screen, export, receipt and PDF gets the same answer without
 * each one re-implementing the matching.
 */

export type PersonRecord = {
  id: string;
  /** Working/display name - what the app shows. */
  name?: string | null;
  /** Legal/formal name. */
  fullName?: string | null;
  username?: string | null;
  email?: string | null;
};

export type PersonDirectory = {
  /** Stable identity key for a raw name plus an optional id. */
  key(raw: string | null | undefined, id?: string | null): string;
  /** Current register label for a key. */
  label(key: string): string;
  /** True when the key is a registered person. */
  known(key: string): boolean;
  /** Convenience: the one label for a raw name. */
  name(raw: string | null | undefined, id?: string | null): string;
  /** True when both spellings resolve to the same person. */
  same(a: string | null | undefined, b: string | null | undefined): boolean;
};

/** Sentinel stored in the alias index when two people share a spelling. */
const AMBIGUOUS = "\u0000ambiguous";

/** A plausible address - "Cashier @ Main" is a name, not an email. */
const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;

type Entry = {
  id: string;
  label: string;
  /** Token lists of every registered spelling (display, full, username). */
  tokenLists: string[][];
  /** Only display/full names - the prefix scan uses these, not usernames. */
  nameTokenLists: string[][];
};

/** Trim, collapse whitespace and drop zero-width characters. Never returns null. */
export function personText(value: string | null | undefined): string {
  return String(value ?? "")
    .normalize("NFKC")
    .replace(/[\u200B-\u200D\uFEFF]/g, "")
    .trim()
    .replace(/\s+/g, " ");
}

/** Lowercase and remove accents: "José" and "Jose" are one person. */
function fold(value: string): string {
  const lower = value.toLowerCase();
  // Fast path: ASCII has nothing to decompose - the common case by far.
  if (!/[\u0080-\uFFFF]/.test(lower)) return lower;
  return lower
    .normalize("NFD")
    .replace(/\p{M}+/gu, "")
    .normalize("NFC");
}

/**
 * Lowercase words with punctuation removed and accents folded:
 * "Sheillah  K." -> ["sheillah","k"], "JOSÉ" -> ["jose"].
 */
function personTokens(value: string | null | undefined): string[] {
  return fold(personText(value))
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()
    .split(" ")
    .filter(Boolean);
}

/** The address when the text is a plausible email, else "". */
function emailOf(value: string | null | undefined): string {
  const text = personText(value).toLowerCase();
  return EMAIL_RE.test(text) ? text : "";
}

/**
 * Local part with dots/spaces and a +tag removed, so
 * "sheillah.kukunda21+work@gmail.com" meets "sheillahkukunda21@gmail.com".
 */
function localKey(value: string): string {
  const local = value.split("@")[0].split("+")[0];
  return personTokens(local).join("");
}

/**
 * Is `short` a plausible abbreviation of `long`?
 *
 * The first name must match exactly (or be a 3+ letter abbreviation); a
 * trailing initial abbreviates the SURNAME, which may be the last token even
 * when the full name carries middle names ("Mary Nakato" -> "Mary Jane
 * Nakato"). Never used alone to merge - the caller requires a unique
 * candidate.
 */
function isShortFor(short: string[], long: string[]): boolean {
  if (short.length > long.length) return false;
  return short.every((token, i) => {
    const last = i === short.length - 1;
    // A trailing initial abbreviates the surname, but the name may carry
    // middle names ("Mary Nakato" -> "Mary Jane Nakato") or put the surname
    // first ("John K" -> "John Kato Peter"): try both positions.
    const targets = last && short.length > 1 ? [long[i], long[long.length - 1]] : [long[i]];
    if (targets.includes(token)) return true;
    if (i === 0) {
      return token.length >= 3 && targets.some((t) => t.startsWith(token));
    }
    return targets.some((t) => t.startsWith(token));
  });
}

export function buildPersonDirectory(
  people: readonly PersonRecord[] = []
): PersonDirectory {
  const byId = new Map<string, Entry>();
  /** Exact spelling (tokens joined) -> id, or AMBIGUOUS. */
  const alias = new Map<string, string>();
  /** Email local part (compact) -> id, or AMBIGUOUS. */
  const byLocalPart = new Map<string, string>();
  /** First token -> every person whose registered name starts with it. */
  const byFirstToken = new Map<string, Set<string>>();
  /** First token of a display/full name only - the prefix scan's index. */
  const byFirstName = new Map<string, Set<string>>();
  /** Sorted tokens -> id, for names written in another order. */
  const bySortedTokens = new Map<string, string>();
  /** First spelling seen for an unregistered name, kept for display. */
  const fallbackLabel = new Map<string, string>();

  const claim = (index: Map<string, string>, key: string, id: string) => {
    if (!key) return;
    const prev = index.get(key);
    if (prev && prev !== id) index.set(key, AMBIGUOUS);
    else index.set(key, id);
  };

  for (const person of people) {
    const id = person?.id;
    if (!id) continue;

    // The same id can appear more than once (a joined register): keep the
    // first label but every alias, never discard the later record.
    let entry = byId.get(id);
    if (!entry) {
      entry = {
        id,
        label:
          personText(person.name) ||
          personText(person.fullName) ||
          personText(person.username) ||
          personText(person.email) ||
          "Unknown",
        tokenLists: [],
        nameTokenLists: [],
      };
      byId.set(id, entry);
    }

    for (const raw of [person.name, person.fullName, person.username]) {
      const tokens = personTokens(raw);
      const asEmail = emailOf(raw);
      if (asEmail) {
        // A display name that is itself an address must resolve to itself.
        claim(alias, asEmail, id);
        const local = localKey(asEmail);
        if (local) claim(byLocalPart, local, id);
      }
      if (!tokens.length) continue;
      entry.tokenLists.push(tokens);
      if (raw === person.name || raw === person.fullName) {
        entry.nameTokenLists.push(tokens);
      }
      claim(alias, tokens.join(" "), id);
      claim(bySortedTokens, [...tokens].sort().join(" "), id);
      if (!byFirstToken.has(tokens[0])) byFirstToken.set(tokens[0], new Set());
      byFirstToken.get(tokens[0])!.add(id);
    }

    for (const list of entry.nameTokenLists) {
      const head = list[0];
      if (!byFirstName.has(head)) byFirstName.set(head, new Set());
      byFirstName.get(head)!.add(id);
    }

    const email = emailOf(person.email);
    if (email) {
      claim(alias, email, id);
      const local = localKey(email);
      if (local) claim(byLocalPart, local, id);
    }
  }

  const resolveTokens = (tokens: string[]): string | null => {
    if (!tokens.length) return null;

    const exact = alias.get(tokens.join(" "));
    if (exact) return exact === AMBIGUOUS ? null : exact;

    // Candidates that share the first token, plus (for a 3+ letter first
    // token) anyone whose first name starts with it - "Shei" can reach
    // "Sheillah", and "Sam" sees both "Sam" and "Samuel". The scan walks the
    // name-only index (not usernames) and stops as soon as it is ambiguous:
    // more candidates can never resolve it.
    const candidates = new Set<string>();
    const consider = (id: string) => {
      const entry = byId.get(id);
      if (!entry) return;
      const matched = entry.tokenLists.some((list) => {
        // A one-word register entry ("John") must not absorb a longer,
        // possibly different name ("John Kamau").
        const reverse =
          !(list.length === 1 && tokens.length > 1) && isShortFor(list, tokens);
        return isShortFor(tokens, list) || reverse;
      });
      if (matched) candidates.add(id);
    };
    for (const id of byFirstToken.get(tokens[0]) ?? []) consider(id);
    if (tokens[0].length >= 3) {
      for (const [head, ids] of byFirstName) {
        if (candidates.size > 1) break;
        if (head !== tokens[0] && head.startsWith(tokens[0])) {
          for (const id of ids) consider(id);
        }
      }
    }

    // The same tokens in another order: "Kukundakwe Sheillah". It joins the
    // same decision, so it can never override an ambiguity.
    const sorted = bySortedTokens.get([...tokens].sort().join(" "));
    if (sorted === AMBIGUOUS) return null;
    if (sorted) candidates.add(sorted);

    if (candidates.size === 1) return [...candidates][0];
    if (candidates.size > 1) return null;

    // A bare handle like "sheillahkukunda21" - only after real names failed,
    // so an email local part never outranks a person actually named that.
    if (tokens.length === 1) {
      const local = byLocalPart.get(tokens[0]);
      if (local && local !== AMBIGUOUS) return local;
    }
    return null;
  };

  const resolveId = (raw: string | null | undefined): string | null => {
    const text = personText(raw);
    if (!text) return null;

    const email = emailOf(text);
    if (email) {
      const exact = alias.get(email);
      if (exact) return exact === AMBIGUOUS ? null : exact;
      const local = byLocalPart.get(localKey(email));
      return local && local !== AMBIGUOUS ? local : null;
    }
    return resolveTokens(personTokens(text));
  };

  const key = (raw: string | null | undefined, id?: string | null): string => {
    if (id && byId.has(id)) return `id:${id}`;
    // Tokenise once: the resolver and the fallback key share it.
    const text = personText(raw);
    const tokens = personTokens(text);
    if (!tokens.length && !emailOf(text)) return `name:${text.toLowerCase() || "unknown"}`;
    const resolved = emailOf(text) ? resolveId(text) : resolveTokens(tokens);
    if (resolved) return `id:${resolved}`;
    // Same tokens, same key - so punctuation and spacing variants of an
    // unregistered name group together too.
    // Text with no letters/digits (an emoji name) still needs a distinct key.
    const normalised = tokens.join(" ") || text.toLowerCase() || "unknown";
    if (text && !fallbackLabel.has(normalised)) {
      fallbackLabel.set(normalised, text);
    }
    return `name:${normalised}`;
  };

  const label = (k: string): string => {
    if (k.startsWith("id:")) {
      const id = k.slice(3);
      return byId.get(id)?.label ?? id;
    }
    const text = k.slice(5);
    return fallbackLabel.get(text) ?? text;
  };

  return {
    key,
    label,
    known: (k) => k.startsWith("id:") && byId.has(k.slice(3)),
    name: (raw, id) => label(key(raw, id)),
    same: (a, b) => {
      if (!personText(a) || !personText(b)) return false;
      return key(a) === key(b);
    },
  };
}

/* ------------------------------------------------------------------------- *
 * Active directory - set once by AppLayout, read anywhere (same pattern as
 * setActiveNumberFormat in lib/numberFormat).
 * ------------------------------------------------------------------------- */

let activeDirectory: PersonDirectory = buildPersonDirectory([]);
let activeSource: readonly PersonRecord[] | null = null;

/** Install the register for the current session. Cheap when unchanged. */
export function setActivePersonDirectory(
  people: readonly PersonRecord[] | null | undefined
): PersonDirectory {
  if (!Array.isArray(people)) return activeDirectory;
  if (people !== activeSource) {
    activeSource = people;
    activeDirectory = buildPersonDirectory(people);
  }
  return activeDirectory;
}

export function getActivePersonDirectory(): PersonDirectory {
  return activeDirectory;
}

/** One label for a raw snapshot name (and optional id). "" when there is nothing to show. */
export function personLabel(
  raw: string | null | undefined,
  id?: string | null
): string {
  const directory = activeDirectory;
  const text = personText(raw);
  if (!text && !(id && directory.known(`id:${id}`))) return "";
  return directory.label(directory.key(raw, id));
}

/** One identity key for a raw snapshot name (and optional id). */
export function personKey(
  raw: string | null | undefined,
  id?: string | null
): string {
  return activeDirectory.key(raw, id);
}

/** True when two spellings are the same person in the active register. */
export function samePerson(
  a: string | null | undefined,
  b: string | null | undefined
): boolean {
  return activeDirectory.same(a, b);
}
