// Links a sign-in CLI prints or asks a browser to open. Only an https link on
// one of the vendor's own hosts is shown to the user or opened, so a CLI that
// prints something unexpected can't send the user anywhere else.

const MAX_URL_LENGTH = 16_384;

// biome-ignore lint/suspicious/noControlCharactersInRegex: terminal escape sequences are control characters.
const ANSI = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])/g;

/** Terminal text without its colour and cursor escapes. */
export function stripAnsi(text: string): string {
  return text.replace(ANSI, "");
}

/** `value` when it is an https link on `hosts` (or a subdomain of one), else undefined. */
export function vendorSignInUrl(value: string, hosts: readonly string[]): string | undefined {
  const text = value.trim();
  if (text.length === 0 || text.length > MAX_URL_LENGTH || /\s/.test(text)) return undefined;
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return undefined;
  }
  if (url.protocol !== "https:" || url.username !== "" || url.password !== "") return undefined;
  const host = url.hostname.toLowerCase();
  return hosts.some((allowed) => host === allowed || host.endsWith(`.${allowed}`))
    ? text
    : undefined;
}

/** The first vendor sign-in link in a chunk of (possibly coloured) terminal output. */
export function findVendorSignInUrl(text: string, hosts: readonly string[]): string | undefined {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: BEL ends an OSC 8 hyperlink.
  for (const candidate of stripAnsi(text).match(/https:\/\/[^\s"'<>\x07]+/g) ?? []) {
    const url = vendorSignInUrl(candidate.replace(/[).,;]+$/, ""), hosts);
    if (url) return url;
  }
  return undefined;
}
