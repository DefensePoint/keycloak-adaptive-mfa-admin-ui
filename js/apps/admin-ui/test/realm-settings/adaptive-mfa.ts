import { expect, type Page, type Route } from "@playwright/test";
import adminClient from "../utils/AdminClient.ts";
import { switchOn } from "../utils/form.ts";
import { login } from "../utils/login.ts";
import { goToRealm, goToRealmSettings } from "../utils/sidebar.ts";
import { goToSecurityDefensesTab } from "./security-defenses.ts";

/**
 * Shared helpers for the Adaptive MFA specs.
 *
 * The AMFA endpoints are stubbed rather than hit for real, so the specs can
 * reproduce HTTP failures deterministically and, more importantly, can never
 * write to a real configuration. The full-stack counterpart that deliberately
 * mocks nothing is adaptive-mfa-threshold-e2e.spec.ts.
 */

export const SETTINGS_GET = "**/amfa-api/fetchAdaptiveMFAParameters";
export const SETTINGS_PUT = "**/amfa-api/updateAdaptiveMFAParameters";
export const SCORING_GET = "**/amfa-api/fetchScoringConfig";
export const SCORING_PUT = "**/amfa-api/updateScoringConfig";
export const GROUPS = "**/amfa-api/groups";
export const COUNTRIES = "**/amfa-api/countries";

/** The endpoint test realms get; every call through it is stubbed. */
export const STUB_ENDPOINT = "http://amfa.test";

export const ENGINE_DOWN_BODY = JSON.stringify({
  error: "AMFA engine unreachable: adaptive_auth:80 failed to respond",
});

/** What the SPI answers when the engine refuses a write as invalid. */
export const REFUSED_BODY = JSON.stringify({
  error: 'AMFA engine returned HTTP 422: {"detail":"invalid"}',
});

/** What the SPI answers when the engine's config write limit refuses a write. */
export const WRITE_LIMIT_BODY = JSON.stringify({
  error:
    'AMFA engine returned HTTP 429: {"success":false,"message":"Rate limit exceeded"}',
});

/** The engine's GET fills an effective threshold, so this is never absent. */
export const EFFECTIVE_DAYS = 40;

/** A realistic parameter set: one weighted signal plus the dormancy signal. */
export function parameters(realm: string) {
  return [
    {
      realm_id: realm,
      group_id: "default",
      parameter_name: "client",
      weight: 3,
      disabled: false,
      whitelist: null,
      blacklist: null,
    },
    {
      realm_id: realm,
      group_id: "default",
      parameter_name: "inactive_account",
      weight: 3,
      disabled: false,
      whitelist: null,
      blacklist: null,
      inactive_days: EFFECTIVE_DAYS,
    },
  ];
}

type Response = { status: number; body: string };
/**
 * One answer, a sequence answered in order whose last entry repeats, or a
 * function asked for each answer.
 */
type Answers = Response | Response[] | (() => Response);

/** A write the page made, in the order it made them, and the realm it went to. */
export type Write = {
  kind: "settings" | "scoring" | "realm";
  payload: any;
  realm?: string;
};

export type Stubs = {
  realm: string;
  settingsGet?: Answers;
  settingsPut?: Answers;
  scoringGet?: Answers;
  scoringPut?: Answers;
  /** When set, the Keycloak realm update (the AMFA attributes) answers this. */
  realmPut?: Response;
  /** Receives every write, AMFA and realm, in order. */
  onWrite?: (write: Write) => void;
  /** Receives the parsed body of each save, for asserting what the UI sends. */
  onSave?: (payload: any) => void;
  /** When set, the settings GET waits for this before answering. */
  settingsGetGate?: Promise<unknown>;
  /** When set, the scoring GET waits for this before answering. */
  scoringGetGate?: Promise<unknown>;
  /** When set, every settings write waits for this before answering. */
  settingsPutGate?: Promise<unknown>;
  /** Groups offered in the group-override selector. Defaults to none. */
  groups?: { id: string; name: string }[];
  /**
   * When set, the engine keeps what it accepts: a settings or scoring write
   * answered 2xx is what the next read of it answers, as a real engine does.
   */
  engineKeepsWrites?: boolean;
};

/**
 * Stub every AMFA endpoint. Defaults are all-healthy, so a caller only has to
 * describe the one thing it wants to go wrong.
 */
export async function stubAmfa(page: Page, stubs: Stubs) {
  const json = (r: Response) => ({
    status: r.status,
    contentType: "application/json",
    body: r.body,
  });

  const answer = (answers: Answers | undefined) => {
    if (typeof answers === "function") {
      return answers;
    }
    const list = Array.isArray(answers)
      ? [...answers]
      : [answers ?? { status: 200, body: '"success"' }];
    return () => (list.length > 1 ? list.shift()! : list[0]);
  };
  const settingsGet = answer(
    stubs.settingsGet ?? {
      status: 200,
      body: JSON.stringify(parameters(stubs.realm)),
    },
  );
  const settingsPut = answer(stubs.settingsPut);
  const scoringGet = answer(
    stubs.scoringGet ?? { status: 200, body: JSON.stringify({ mode: "weight" }) },
  );
  const scoringPut = answer(stubs.scoringPut);
  const realmOf = (r: Route) =>
    decodeURIComponent(
      /\/realms\/([^/]+)\/amfa-api\//.exec(r.request().url())?.[1] ?? "",
    );
  const parsed = (r: Route) => {
    try {
      return JSON.parse(r.request().postData() ?? "{}");
    } catch {
      return null;
    }
  };

  // Lookup lists: always healthy, never under test here.
  await page.route(GROUPS, (r: Route) =>
    r.fulfill(json({ status: 200, body: JSON.stringify(stubs.groups ?? []) })),
  );
  await page.route(COUNTRIES, (r: Route) =>
    r.fulfill(json({ status: 200, body: "[]" })),
  );

  // What the engine holds after a write it accepted, when it keeps writes.
  const kept: { settings?: string; scoring?: string } = {};
  const keep = (kind: "settings" | "scoring", r: Route, answered: Response) => {
    if (
      stubs.engineKeepsWrites &&
      answered.status >= 200 &&
      answered.status < 300
    ) {
      const payload = parsed(r);
      kept[kind] = JSON.stringify(
        kind === "settings" ? (payload?.parameters ?? payload) : payload,
      );
    }
    return answered;
  };

  await page.route(SETTINGS_GET, async (r: Route) => {
    await stubs.settingsGetGate;
    const answered = settingsGet();
    return r.fulfill(
      json(kept.settings ? { status: 200, body: kept.settings } : answered),
    );
  });
  await page.route(SCORING_GET, async (r: Route) => {
    await stubs.scoringGetGate;
    const answered = scoringGet();
    return r.fulfill(
      json(kept.scoring ? { status: 200, body: kept.scoring } : answered),
    );
  });
  await page.route(SETTINGS_PUT, async (r: Route) => {
    stubs.onSave?.(parsed(r));
    stubs.onWrite?.({
      kind: "settings",
      payload: parsed(r),
      realm: realmOf(r),
    });
    await stubs.settingsPutGate;
    return r.fulfill(json(keep("settings", r, settingsPut())));
  });
  await page.route(SCORING_PUT, (r: Route) => {
    stubs.onWrite?.({ kind: "scoring", payload: parsed(r), realm: realmOf(r) });
    return r.fulfill(json(keep("scoring", r, scoringPut())));
  });
  // Only the realm's own PUT; its GETs and everything below it pass through.
  await page.route(`**/admin/realms/${stubs.realm}`, (r: Route) => {
    if (r.request().method() !== "PUT") {
      return r.fallback();
    }
    stubs.onWrite?.({ kind: "realm", payload: parsed(r), realm: stubs.realm });
    return stubs.realmPut ? r.fulfill(json(stubs.realmPut)) : r.fallback();
  });
}

export async function goToAdaptiveMfa(
  page: Page,
  realm: string,
  /**
   * Runs before the page loads its configuration, after the rest of the
   * console loaded. The page mounts, and starts loading, when its own tab
   * opens.
   */
  beforeOpen?: () => Promise<void>,
) {
  // The page reads the switch from the realm when the tab opens, and a click
  // before that answers would be undone by it. The realm is switched on here
  // first, so the realm's answer always turns the switch on. It gets an
  // endpoint too: the page loads the settings only through a saved one.
  const stored = await adminClient.getRealm(realm);
  if (
    stored?.attributes?.adaptiveToggle !== "true" ||
    !stored?.attributes?.adaptiveAuthEndpoint
  ) {
    await adminClient.updateRealm(realm, {
      ...stored,
      attributes: {
        ...stored?.attributes,
        adaptiveToggle: "true",
        adaptiveAuthEndpoint:
          stored?.attributes?.adaptiveAuthEndpoint || STUB_ENDPOINT,
      },
    });
  }
  await login(page);
  await goToRealm(page, realm);
  await goToRealmSettings(page);
  await beforeOpen?.();
  await goToSecurityDefensesTab(page);
  await page.getByRole("tab", { name: "Adaptive MFA" }).click();
  const toggle = page.locator("#adaptiveToggle");
  // The whole form body, Save included, is gated behind this toggle. Must be
  // idempotent: a successful save persists adaptiveToggle=true through the
  // Keycloak admin API, which is deliberately not stubbed, so blindly
  // force-clicking would switch it back off. The form starts off until the
  // realm answers, and a click toggles: one decided before that answer and
  // landing after it switches AMFA off again, so the state is checked anew
  // before every click.
  await expect(async () => {
    if (!(await toggle.isChecked())) {
      await switchOn(page, toggle);
    }
    await expect(toggle).toBeChecked({ timeout: 1000 });
  }).toPass();
  await expect(toggle).toBeChecked();
}

/**
 * Open a signal's expandable row; its fields only mount once expanded.
 *
 * Takes the signal KEY (e.g. "inActiveAcc", "geoLoc") and uses the toggle's
 * stable `expandId`. Matching on the visible row name is fragile here because
 * "Geolocation" is a prefix of "Geolocation Cluster".
 */
export async function expandSignal(page: Page, signalKey: string) {
  // PatternFly renders the toggle id as `${expandId}${rowIndex}`, e.g.
  // "inActiveAcc-expand5", so match on the prefix rather than the row's
  // position, which shifts whenever a signal is added or reordered.
  await page.locator(`[id^="${signalKey}-expand"]`).click();
}

export const alert = (page: Page) => page.getByTestId("last-alert");
export const saveButton = (page: Page) => page.getByTestId("amfa-save");
export const blockedNotice = (page: Page) => page.getByTestId("amfa-save-blocked");
export const daysField = (page: Page) => page.locator("#inActiveAcc-days");

/** The `inactive_account` row the UI sent for the realm/default scope. */
export function savedDormancyRow(payload: any) {
  return payload?.parameters?.find(
    (p: any) =>
      p.parameter_name === "inactive_account" &&
      (p.group_id ?? "default") === "default",
  );
}
