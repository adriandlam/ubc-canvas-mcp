import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { platform } from 'node:os';
import { join } from 'node:path';
import { isLoginPage } from './canvas';

/**
 * UBC's sign-in page. The saved password is only ever typed here, which also keeps it away from any other Canvas
 * instance set with `CANVAS_URL`.
 */
const CWL = 'https://authentication.ubc.ca/';
const SECRET = { service: 'ubc-canvas-mcp', name: 'cwl' };
/** How long a person gets to sign in in the visible window; another server waits this long for them too. */
const SIGN_IN_WAIT = 5 * 60_000;

type Login = { username: string; password: string };

/**
 * Signs in to Canvas through CWL in a real browser and keeps the resulting session cookie.
 *
 * The browser profile keeps Duo's 30-day device trust, but not the Canvas or CWL session cookies, so every renewal
 * goes through the CWL form: filled from the keychain if a login was saved, otherwise by the user in a visible window.
 */
export function createAuth(base: URL, dir: string) {
  const sessionFile = join(dir, 'cookie');
  let current: string | null = null;
  let renewing: Promise<string> | null = null;

  const onCanvas = (url: URL) => url.origin === base.origin && !isLoginPage(url, base);

  async function savedSession(): Promise<string | null> {
    return Bun.file(sessionFile).text().then((s) => s || null, () => null);
  }

  async function savedLogin(): Promise<Login | null> {
    const s = await Bun.secrets.get(SECRET);
    return s ? JSON.parse(s) : null;
  }

  /**
   * Opens the browser and signs in, returning the Canvas cookie, or `null` if sign-in didn't finish.
   * `headless` only gets through CWL when a saved login can fill the form. `replaceRejected` is for right after CWL
   * turned the saved login down: like a password manager, the login the person types in the window takes its place.
   */
  async function signIn(headless: boolean, replaceRejected = false): Promise<string | null> {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const before = await savedSession();
    const { chromium } = await import('playwright-core'); // dynamic, so serving doesn't load Playwright
    const ctx = await chromium
      .launchPersistentContext(join(dir, 'profile'), { ...browser(), headless, viewport: null })
      .catch((e: Error) => {
        if (/ProcessSingleton|already running/i.test(e.message)) return null;
        if (/is not found at|Executable doesn't exist/i.test(e.message))
          throw new Error(`No browser found. Install Chrome${platform() === 'win32' ? ' or Edge' : ''}, or set UBC_CANVAS_BROWSER to the path of another Chromium-based browser (Brave, Helium, Chromium).`);
        throw e;
      });
    if (!ctx) return sessionSavedSince(before);
    try {
      const page = ctx.pages()[0] ?? (await ctx.newPage());
      let retyped: Login | null = null;
      if (replaceRejected) {
        await page.exposeFunction('cwlSubmitted', (username: string, password: string) => {
          if (page.url().startsWith(CWL) && username && password) retyped = { username, password };
        });
        // Reads the CWL form as it's submitted, and only on CWL's own pages.
        await page.addInitScript(() => {
          if (location.origin !== 'https://authentication.ubc.ca') return;
          addEventListener('submit', (e) => {
            const field = (name: string) => ((e.target as HTMLFormElement).elements.namedItem(name) as HTMLInputElement | null)?.value;
            (window as any).cwlSubmitted(field('j_username'), field('j_password'));
          }, true);
        });
      }
      await page.goto(base.href, { waitUntil: 'domcontentloaded' });
      const login = await savedLogin();
      const autofill = !!login && page.url().startsWith(CWL);
      if (autofill) {
        await page.locator('input[name=j_username]').fill(login.username);
        await page.locator('input[name=j_password]').fill(login.password);
        const password = page.locator('input[name=j_password]');
        await page.locator('button[name=_eventId_proceed]').click();
        await password.waitFor({ state: 'detached', timeout: 15_000 }).catch(() => {});
        await page.waitForLoadState('domcontentloaded');
        if (await password.isVisible()) {
          // CWL showed its form again: the saved password is wrong. Retrying it could lock the account.
          await Bun.secrets.delete(SECRET);
          console.error('CWL turned down the saved login, so it was deleted. The login typed in the window next replaces it.');
          if (headless) return null;
        }
      }
      if (!onCanvas(new URL(page.url())) && (autofill || !headless)) {
        if (!headless)
          console.error(autofill ? 'Approve Duo in the browser window if it asks. It closes by itself when you are done.' : 'Log in with your CWL in the browser window. It closes by itself when you are done.');
        // Duo lets a trusted browser straight through; otherwise this waits for MFA in the window.
        await page.waitForURL(onCanvas, { timeout: headless ? 60_000 : SIGN_IN_WAIT }).catch(() => {});
      }
      if (!onCanvas(new URL(page.url()))) return null;
      if (retyped) await Bun.secrets.set({ ...SECRET, value: JSON.stringify(retyped) });

      const cookie = (await ctx.cookies(base.href)).map((c) => `${c.name}=${c.value}`).join('; ');
      writeFileSync(sessionFile, cookie, { mode: 0o600 });
      return cookie;
    } finally {
      await ctx.close();
    }
  }

  /**
   * Waits for another server to finish signing in and returns the session it saved.
   *
   * Claude Code and Claude Desktop each run a server, and only one can hold the browser profile at a time.
   */
  async function sessionSavedSince(before: string | null): Promise<string | null> {
    for (let waited = 0; waited < SIGN_IN_WAIT; waited += 1000) {
      await Bun.sleep(1000);
      const now = await savedSession();
      if (now && now !== before) return now;
    }
    return null;
  }

  async function renew(stale?: string): Promise<string> {
    const saved = await savedSession();
    if (saved && saved !== stale) return saved;
    // Without a saved login only a person can get through CWL, so go straight to the window.
    const hadLogin = !!(await savedLogin());
    const headless = hadLogin ? await signIn(true) : null;
    // signIn deletes a login CWL turns down; the person then signs in by hand, and that login replaces it.
    const cookie = headless || (await signIn(false, hadLogin && !(await savedLogin())));
    if (!cookie) throw new Error('Could not sign in to Canvas. Run `ubc-canvas-mcp login`.');
    return cookie;
  }

  return {
    /** A cookie header for Canvas; pass the one Canvas rejected to renew it. Concurrent callers share one renewal. */
    async cookie(stale?: string): Promise<string> {
      if (current && current !== stale) return current;
      renewing ??= renew(stale).finally(() => (renewing = null));
      return (current = await renewing);
    },

    /** Signs in in a visible window. `remember` first asks for the CWL login in the terminal and saves it. */
    async login(remember: boolean): Promise<void> {
      if (remember) {
        const username = await ask('CWL login name: ');
        const password = await ask('CWL password (not shown): ', true);
        if (!username || !password) throw new Error('Login name and password are both needed to remember them.');
        await Bun.secrets.set({ ...SECRET, value: JSON.stringify({ username, password } satisfies Login) });
      }
      current = await signIn(false);
      if (!current) throw new Error('Login did not finish.');
    },

    /** Forgets everything: the browser profile (and with it Duo's device trust), the session and the saved login. */
    async logout(): Promise<void> {
      rmSync(join(dir, 'profile'), { recursive: true, force: true });
      rmSync(sessionFile, { force: true });
      await Bun.secrets.delete(SECRET);
    },
  };
}

/** Every Windows has Edge; elsewhere Playwright finds Chrome. Other Chromium browsers need `UBC_CANVAS_BROWSER`. */
function browser() {
  const path = process.env.UBC_CANVAS_BROWSER;
  return path ? { executablePath: path } : { channel: platform() === 'win32' ? 'msedge' : 'chrome' };
}

/** Reads a line typed in the terminal; `hidden` doesn't echo it. */
function ask(question: string, hidden = false): Promise<string> {
  const { stdin, stdout } = process;
  if (!stdin.isTTY) throw new Error('`login --remember` asks for your CWL login, so run it in a terminal.');
  stdout.write(question);
  stdin.setRawMode(true);
  stdin.resume();
  return new Promise((resolve) => {
    let line = '';
    const onData = (chunk: Buffer) => {
      for (const ch of chunk.toString('utf8')) {
        if (ch === '\u0003') process.exit(130); // Ctrl+C
        if (ch === '\r' || ch === '\n') {
          stdin.off('data', onData);
          stdin.setRawMode(false);
          stdin.pause();
          stdout.write('\n');
          return resolve(line.trim());
        }
        if (ch === '\u007f' || ch === '\b') {
          if (line && !hidden) stdout.write('\b \b');
          line = line.slice(0, -1);
        } else {
          line += ch;
          if (!hidden) stdout.write(ch);
        }
      }
    };
    stdin.on('data', onData);
  });
}
