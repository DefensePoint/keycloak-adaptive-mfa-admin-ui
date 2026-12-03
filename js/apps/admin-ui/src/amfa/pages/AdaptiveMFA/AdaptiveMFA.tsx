import { Control, Controller, FieldValues, FormProvider, useFieldArray, useForm, useWatch } from "react-hook-form";
import { MultiLineInput } from "../../../components/multi-line-input/MultiLineInput";
import {
  ActionGroup,
  Alert,
  AlertVariant,
  Button,
  Card,
  CardBody,
  CardHeader,
  CardTitle,
  Form,
  FormGroup,
  FormHelperText,
  FormSection,
  FormSelect,
  FormSelectOption,
  HelperText,
  HelperTextItem,
  Switch,
  TextArea,
  TextInput,
} from "@patternfly/react-core";
import { PlusCircleIcon } from "@patternfly/react-icons";
import {
  ExpandableRowContent,
  Table,
  Tbody,
  Td,
  Th,
  Thead,
  Tr,
} from "@patternfly/react-table";
import { useTranslation } from "react-i18next";
import { useEffect, useRef, useState } from "react";
import { useAdminClient } from "../../../admin-client";
import "./css/amfa.css"
import { useRealm } from "../../../context/realm-context/RealmContext";
import { HelpItem, useAlerts } from "@keycloak/keycloak-ui-shared";
import MultiSelect from "../../components/MultiSelect";
import fallbackCountries from '../../assets/countries.json';
import { getAuthorizationHeaders } from "../../../utils/getAuthorizationHeaders";

// Pause before the one retry of a failed AMFA write. Long enough for a config
// lock or a restarting engine to clear, short enough that Save still feels quick.
const AMFA_WRITE_RETRY_DELAY_MS = 1500;

type ScoringPayload = { mode?: string; bias?: number; thresholds?: number[] };

/* The engine endpoint must be an absolute http(s) URL, as the login calls it. */
const isHttpUrl = (value: string) => {
  try {
    const url = new URL(value);
    return (
      (url.protocol === "http:" || url.protocol === "https:") && !!url.host
    );
  } catch {
    return false;
  }
};

// When the engine cannot be reached, the login continues at the realm's fallback
// risk level: 1 to 4, and 3 (a step-up) for a realm without one or with another
// value. The page shows and saves that same level, so a save never lowers it.
const DEFAULT_FALLBACK_RISK = 3;
const isFallbackRisk = (value: unknown) =>
  /^[1-4]$/.test(String(value ?? "").trim());
const effectiveFallbackRisk = (stored: unknown) =>
  isFallbackRisk(stored)
    ? Number(String(stored).trim())
    : DEFAULT_FALLBACK_RISK;

// The SPI reports an engine refusal as "AMFA engine returned HTTP <status>: ...",
// so the engine's config write limit is recognised from that text. A refusal is
// not counted against the limit, and the window slides, so the one retry is
// still worth making.
const isWriteLimited = (failure: string | null) =>
  !!failure && /(returned HTTP|^HTTP) 429\b/.test(failure);

// A 4xx from the engine or from Keycloak is a refusal, so the write was not
// applied, and so is a 502 for the token Keycloak could not get: it calls the
// engine only with one. Anything else (no answer, the engine unreachable or
// failing) may have reached the engine before the answer was lost.
const isRefusal = (failure: string) =>
  /(returned HTTP|^HTTP) 4\d\d\b/.test(failure) ||
  /^HTTP 502: .*Could not get a token for the /.test(failure);

type WriteResult = { failure: string | null; unsure: boolean };

// A save refused by the write limit. Shown as it is, without the generic
// "An error occurred" prefix or the raw engine response.
class WriteLimitError extends Error {}

// A scoring config in one comparable form: the engine answers a missing value
// as null, the form leaves it out.
const sameScoring = (a: ScoringPayload | null, b: ScoringPayload | null) => {
  const canonical = (c: ScoringPayload | null) =>
    JSON.stringify([c?.mode ?? null, c?.bias ?? null, c?.thresholds ?? null]);
  return a !== null && b !== null && canonical(a) === canonical(b);
};

// The realm attributes the page writes, as stored. A save compares them, and
// the engine's settings, with what the page loaded, so it never writes an
// older view over settings changed elsewhere since (by another admin or the
// REST API).
const AMFA_REALM_ATTRIBUTES = [
  "adaptiveToggle",
  "adaptiveAuthEndpoint",
  "fallbackRisk",
  "notifyUsersRiskyLogin",
] as const;
type AmfaRealmAttribute = (typeof AMFA_REALM_ATTRIBUTES)[number];
type AmfaRealmValues = Record<AmfaRealmAttribute, string>;

const amfaRealmValues = (attributes?: Record<string, any>): AmfaRealmValues =>
  Object.fromEntries(
    AMFA_REALM_ATTRIBUTES.map((name) => [
      name,
      String(attributes?.[name] ?? "").trim(),
    ]),
  ) as AmfaRealmValues;

// The engine's answer in one comparable form, with object keys sorted. Lists
// keep their order, except the settings list itself (see canonicalSettings).
const canonicalJson = (value: unknown): string => {
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(",")}]`;
  }
  if (value !== null && typeof value === "object") {
    return `{${Object.keys(value)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonicalJson((value as any)[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value ?? null);
};

// The engine lists the same settings in no fixed order.
const canonicalSettings = (value: unknown): string =>
  Array.isArray(value)
    ? `[${value.map(canonicalJson).sort().join(",")}]`
    : canonicalJson(value);

type EngineSnapshot = { signals: string; scoring: string };

// The OS and VPN lists are free text, and an empty or blank row (left by
// "Add value" or by clearing a row) means nothing: it is neither sent to the
// engine, which stores the lists as given, nor shown again on load.
const toListEntries = (value?: string): string[] =>
  value
    ? value
        .split("##")
        .map((entry) => entry.trim())
        .filter((entry) => entry !== "")
    : [];

const fromListEntries = (list?: string[] | null): string =>
  (list ?? []).filter((entry) => entry.trim() !== "").join("##");

const WEIGHT_OPTIONS = [
  { label: "Low", value: "1" },
  { label: "Medium", value: "2" },
  { label: "High", value: "3" },
];

const amfaFieldLabel = {
  fontSize: "13px",
  fontWeight: 500,
  marginBottom: "6px",
  color: "var(--pf-v5-global--Color--100)",
} as const;

const amfaHelpText = {
  gridColumn: "1 / -1",
  fontSize: "13px",
  color: "var(--pf-v5-global--Color--200)",
} as const;

// The engine skips the allow and deny lists of a signal that is switched off,
// so entries saved while it is off are kept but never applied. Nothing else on
// the page says so, and the switch sits in another row from the lists.
const ListsOffWarning = ({
  control,
  scope,
  lists,
}: {
  control: Control<any>;
  scope: string;
  lists: string[];
}) => {
  const { t } = useTranslation();
  const [isDisabled, ...values] = useWatch({
    control,
    name: [`${scope}.isDisabled`, ...lists.map((list) => `${scope}.${list}`)],
  }) as unknown[];
  const hasEntries = values.some((value) =>
    Array.isArray(value)
      ? value.some((entry) => String(entry ?? "").trim() !== "")
      : String(value ?? "")
          .split("##")
          .some((entry) => entry.trim() !== ""),
  );
  if (String(isDisabled) !== "true" || !hasEntries) return null;
  return (
    <HelperText style={{ gridColumn: "1 / -1" }} data-testid={`${scope}-lists-off`}>
      <HelperTextItem variant="warning">{t("amfaListsSignalOff")}</HelperTextItem>
    </HelperText>
  );
};

const SIMPLE_SIGNALS: { key: string; label: string; desc: string }[] = [
  { key: "client", label: "client", desc: "adaptive-mfa-client-id-description" },
  { key: "device", label: "device", desc: "adaptive-mfa-device-description" },
  { key: "browserWindow", label: "browserWindow", desc: "adaptive-mfa-browser-window-description" },
  { key: "riskTypeClass", label: "riskTypeClass", desc: "adaptive-mfa-risk-type-class-description" },
  { key: "timeInterval", label: "timeInterval", desc: "adaptive-mfa-time-interval-description" },
  { key: "clientLanguage", label: "clientLanguage", desc: "adaptive-mfa-system-language-description" },
  { key: "screenResolution", label: "screenResolution", desc: "adaptive-mfa-screen-resolution-description" },
  { key: "concurrentSession", label: "concurrentSession", desc: "adaptive-mfa-concurrent-session-description" },
  { key: "loginFailure", label: "loginFailure", desc: "adaptive-mfa-login-failure-description" },
  { key: "recentAccountChange", label: "recentAccountChange", desc: "adaptive-mfa-recent-account-change-description" },
  { key: "geoClusterLabel", label: "geoClusterLabel", desc: "adaptive-mfa-geolocation-cluster-description" },
  { key: "impossibleTravel", label: "impossibleTravel", desc: "adaptive-mfa-impossible-travel-description" },
];

const ARRAY_SIGNALS: { key: string; label: string; desc: string }[] = [
  { key: "ipAddress", label: "amfaIpAddress", desc: "adaptive-mfa-ip-address-description" },
  { key: "operationSystem", label: "operationSystem", desc: "adaptive-mfa-operating-system-description" },
  { key: "dateTime", label: "dataTime", desc: "adaptive-mfa-date-time-description" },
  { key: "geoLoc", label: "geoLoc", desc: "adaptive-mfa-geo-loc-description" },
  { key: "vpnMask", label: "vpnMask", desc: "adaptive-mfa-vpn-mask-description" },
  { key: "inActiveAcc", label: "inActiveAcc", desc: "adaptive-mfa-in-active-account-description" },
];

export type AuthConfigSuper = {
  necessaryParameters: {
    adaptiveToggle: boolean;
    adaptiveAuthEndpoint: string;
    fallbackRisk: number;
    notifyUsersRiskyLogin: boolean;
  };
  client: {
    isDisabled: any;
    weight: string;
  };
  ipAddress: {
    isDisabled: any;
    weight: string;
    insertIPWhitelist?: string;
    insertIPBlacklist?: string;
    groupId: string;
  }[];
  device: {
    isDisabled: any;
    weight: string;
  };
  operationSystem: {
    isDisabled: any;
    weight: string;
    insertOSWhitelist: string;
    insertOSBlacklist: string;
    groupId: string;
  }[];
  browserWindow: {
    isDisabled: any;
    weight: string;
  };


  dateTime: {
    isDisabled: any;
    weight: string;
    startTimeWhitelist: string;
    endTimeWhitelist?: string;
    startTimeBlacklist: string;
    endTimeBlacklist?: string;
    groupId?: string;
  }[];
  riskTypeClass: {
    isDisabled: any;
    weight: string;
  };
  timeInterval: {
    isDisabled: any;
    weight: string;
  };
  geoLoc: {
    isDisabled: any;
    weight: string;
    countriesWhitelist: string[];
    countriesBlacklist: string[];
    groupId: string;
  }[];
  clientLanguage: {
    isDisabled: any;
    weight: string;
  };
  screenResolution: {
    isDisabled: any;
    weight: string;
  };
  vpnMask: {
    isDisabled: any;
    weight: string;
    insertVpnWhitelist?: string;
    insertVpnBlacklist?: string;
    groupId: string;
  }[];
  inActiveAcc: {
    isDisabled: any;
    weight: string;
    groupId: string;
    // Realm-level: only row 0 (the default scope) carries a meaningful value.
    inactiveDays: number;
  }[];
  concurrentSession: {
    isDisabled: any;
    weight: string;
  };
  loginFailure: {
    isDisabled: any;
    weight: string;
  };
  recentAccountChange: {
    isDisabled: any;
    weight: string;
  };
  geoClusterLabel: {
    isDisabled: any;
    weight: string;
  };
  impossibleTravel: {
    isDisabled: any;
    weight: string;
  };
};

interface Parameter {
  name: string;
  weight: string;
  isDisabled: any;
  disabled: any;
  values?: { [key: string]: string[] };
  group_id?: string;
}
interface Group {
  id: string;
  name: string;
}
interface Country {
  name: string;
  code: string;
}

export default function AdaptiveMFA() {
  const { t } = useTranslation();

  const { realm } = useRealm();
  const { addAlert, addError } = useAlerts();
  const [countryOptions, setCountryOptions] = useState([]);
  const { adminClient } = useAdminClient();
  const [groupsOptions, setGroupOptions] = useState([]);
  const [scoringMode, setScoringMode] = useState("weight");
  const [scoringBias, setScoringBias] = useState("");
  const [scoringThresholds, setScoringThresholds] = useState("");
  const [expandedSignals, setExpandedSignals] = useState<string[]>([]);
  // Set when the current configuration could not be loaded. The form then holds
  // its built-in defaults rather than the realm's real settings, so saving would
  // overwrite live config with defaults. Saving is blocked until a reload works.
  const [configLoadFailed, setConfigLoadFailed] = useState(false);
  // Set when the realm itself could not be read. The switch then shows its
  // default rather than the realm's real state, so not even switching off is
  // allowed: it could switch off a realm that has AMFA on.
  const [realmLoadFailed, setRealmLoadFailed] = useState(false);
  // Set until the realm attributes have loaded, and again while the engine's
  // settings and scoring config load. Until then the form holds its built-in
  // defaults too, so saving is blocked the same way.
  const [configLoading, setConfigLoading] = useState(true);
  const [realmLoaded, setRealmLoaded] = useState(false);
  // The engine endpoint the realm has saved. The settings and scoring config are
  // read through it, so a realm without one has none to show or overwrite yet.
  const [storedEndpoint, setStoredEndpoint] = useState("");
  // Whether the engine's settings and scoring config are in the form. They are
  // loaded only while the switch is on: a realm with AMFA off, which every realm
  // is until it is switched on, makes no engine calls and shows no errors.
  const engineLoad = useRef<"idle" | "loading" | "loaded" | "failed">("idle");
  // The risk signals and scoring config as the engine holds them: as loaded, then
  // as last saved. A save that fails part way writes these back, so the realm is
  // never left with half of a save applied.
  const savedSignals = useRef<unknown>(null);
  const savedScoring = useRef<ScoringPayload | null>(null);
  // Set while a save runs. A second save started meanwhile would compare against
  // the same stale saved state, and its put-back could undo the first save.
  // The ref closes the gap before the disabled button renders.
  const [saving, setSaving] = useState(false);
  const savingNow = useRef(false);
  // The AMFA settings the form shows, as loaded and then as last saved: the
  // realm attributes the page writes, and the engine's answers. A save first
  // reads them again and writes nothing if they changed since.
  const loadedRealm = useRef<AmfaRealmValues | null>(null);
  const loadedEngine = useRef<Partial<EngineSnapshot>>({});
  // Set when a save found the settings changed elsewhere. Nothing was written,
  // and saving waits for a reload that shows the current settings.
  const [changedElsewhere, setChangedElsewhere] = useState(false);
  const toggleSignal = (key: string) =>
    setExpandedSignals((prev) =>
      prev.includes(key) ? prev.filter((k) => k !== key) : [...prev, key],
    );

  const enableSwitch = (name: string) => (
    <Controller
      name={name as any}
      control={control}
      render={({ field }) => (
        <Switch
          id={name}
          label={t("on")}
          labelOff={t("off")}
          isChecked={String(field.value) === "false"}
          onChange={(_event, checked) =>
            field.onChange(checked ? "false" : "true")
          }
        />
      )}
    />
  );

  const formSelect = (
    name: string,
    options: { label: string; value: string }[],
    placeholder?: string,
  ) => (
    <Controller
      name={name as any}
      control={control}
      render={({ field }) => (
        <FormSelect
          id={name}
          value={field.value ?? ""}
          onChange={(_event, v) => field.onChange(v)}
        >
          {placeholder !== undefined && (
            <FormSelectOption value="" label={placeholder} />
          )}
          {options.map((o) => (
            <FormSelectOption key={o.value} value={o.value} label={o.label} />
          ))}
        </FormSelect>
      )}
    />
  );

  const weightSelect = (name: string) => formSelect(name, WEIGHT_OPTIONS);

  const listFields = (key: string, index: number) => {
    switch (key) {
      case "ipAddress":
      case "operationSystem":
      case "vpnMask": {
        const wl =
          key === "ipAddress"
            ? "insertIPWhitelist"
            : key === "operationSystem"
              ? "insertOSWhitelist"
              : "insertVpnWhitelist";
        const bl =
          key === "ipAddress"
            ? "insertIPBlacklist"
            : key === "operationSystem"
              ? "insertOSBlacklist"
              : "insertVpnBlacklist";
        // The IP list a save was refused for stays marked until the next save,
        // since the alert that named the bad entries disappears.
        const invalidIps = (list: "allow" | "deny") =>
          key === "ipAddress" &&
          ipError?.index === index &&
          ipError.list === list
            ? ipError.ips
            : null;
        const ipErrorText = (ips: string | null) =>
          ips !== null && (
            <FormHelperText>
              <HelperText>
                <HelperTextItem variant="error">
                  {t("amfaInvalidIps", { ips })}
                </HelperTextItem>
              </HelperText>
            </FormHelperText>
          );
        return (
          <>
            <FormGroup label={t("amfaAllowList")} fieldId={`${key}-wl-${index}`}>
              <MultiLineInput
                id={`${key}-wl-${index}`}
                name={`${key}.${index}.${wl}`}
                aria-label={t("amfaAllowList")}
                addButtonLabel="amfaAddValue"
                validated={invalidIps("allow") !== null ? "error" : "default"}
                stringify
              />
              {ipErrorText(invalidIps("allow"))}
            </FormGroup>
            <FormGroup label={t("amfaDenyList")} fieldId={`${key}-bl-${index}`}>
              <MultiLineInput
                id={`${key}-bl-${index}`}
                name={`${key}.${index}.${bl}`}
                aria-label={t("amfaDenyList")}
                addButtonLabel="amfaAddValue"
                validated={invalidIps("deny") !== null ? "error" : "default"}
                stringify
              />
              {ipErrorText(invalidIps("deny"))}
            </FormGroup>
            {key === "operationSystem" && index === 0 && (
              <div style={amfaHelpText} data-testid="operationSystem-list-help">
                <div>{t("amfaOsListHelp")}</div>
                <div style={{ marginTop: "4px" }}>{t("amfaOsAllowListHelp")}</div>
              </div>
            )}
            {key !== "vpnMask" && (
              <ListsOffWarning control={control} scope={`${key}.${index}`} lists={[wl, bl]} />
            )}
          </>
        );
      }
      case "inActiveAcc":
        // Realm-level, not a per-group override: renderEditor calls
        // listFields(key, 0) for the default scope and listFields(key, index)
        // with index >= 1 inside each group-override card, so gating on index 0
        // keeps the threshold out of the override cards.
        if (index !== 0) return null;
        return (
          <FormGroup
            label={t("amfaInactiveDaysLabel")}
            fieldId="inActiveAcc-days"
          >
            <TextInput
              type="number"
              min={1}
              id="inActiveAcc-days"
              {...register("inActiveAcc.0.inactiveDays" as const, {
                valueAsNumber: true,
              })}
            />
            <div
              style={{
                fontSize: "13px",
                color: "var(--pf-v5-global--Color--200)",
                marginTop: "4px",
              }}
            >
              {t("amfaInactiveDaysHelp")}
            </div>
          </FormGroup>
        );
      case "dateTime":
        return (
          <>
            <FormGroup label={t("amfaAllowList")} fieldId={`dt-wl-${index}`}>
              <div style={{ display: "flex", gap: "8px", alignItems: "center" }}>
                <TextInput
                  type="time"
                  aria-label="allow from"
                  {...register(`dateTime.${index}.startTimeWhitelist` as const)}
                />
                <span>–</span>
                <TextInput
                  type="time"
                  aria-label="allow to"
                  {...register(`dateTime.${index}.endTimeWhitelist` as const)}
                />
              </div>
            </FormGroup>
            <FormGroup label={t("amfaDenyList")} fieldId={`dt-bl-${index}`}>
              <div style={{ display: "flex", gap: "8px", alignItems: "center" }}>
                <TextInput
                  type="time"
                  aria-label="deny from"
                  {...register(`dateTime.${index}.startTimeBlacklist` as const)}
                />
                <span>–</span>
                <TextInput
                  type="time"
                  aria-label="deny to"
                  {...register(`dateTime.${index}.endTimeBlacklist` as const)}
                />
              </div>
            </FormGroup>
          </>
        );
      case "geoLoc":
        return (
          <>
            <FormGroup label={t("Countries Whitelist")} fieldId={`geo-wl-${index}`}>
              <MultiSelect
                name={`geoLoc.${index}.countriesWhitelist`}
                control={control}
                options={countryOptions}
              />
            </FormGroup>
            <FormGroup label={t("Countries Blacklist")} fieldId={`geo-bl-${index}`}>
              <MultiSelect
                name={`geoLoc.${index}.countriesBlacklist`}
                control={control}
                options={countryOptions}
              />
            </FormGroup>
            <ListsOffWarning
              control={control}
              scope={`geoLoc.${index}`}
              lists={["countriesWhitelist", "countriesBlacklist"]}
            />
          </>
        );
      default:
        return null;
    }
  };

  const renderEditor = (
    key: string,
    fieldsArr: any[],
    appendFn: (entry: any) => void,
    removeFn: (index: number) => void,
    emptyGroup: any,
  ) => {
    const overrides = fieldsArr.slice(1);
    return (
      <div style={{ padding: "12px 4px 8px" }}>
        {/* The shared hint speaks of "lists" and of overrides using different
            lists. True for the list-based signals, but wrong for inActiveAcc:
            it has no lists, and its threshold is realm-level, so a group
            override cannot change it. Showing it there contradicted that
            field's own help text directly below. That field states its own
            scope, so the shared hint is simply omitted for it. */}
        {key !== "inActiveAcc" && (
          <div
            data-testid={`${key}-scope-help`}
            style={{
              fontSize: "13px",
              color: "var(--pf-v5-global--Color--200)",
              marginBottom: "12px",
            }}
          >
            {t("amfaDefaultScopeHelp")}
          </div>
        )}
        <div
          style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "24px" }}
        >
          {listFields(key, 0)}
        </div>

        {overrides.length > 0 && (
          <div
            style={{
              fontSize: "13px",
              fontWeight: 500,
              color: "var(--pf-v5-global--Color--200)",
              margin: "24px 0 8px",
            }}
          >
            {t("amfaGroupOverrides")}
          </div>
        )}
        {overrides.map((f: any, i: number) => {
          const index = i + 1;
          return (
            <Card key={f.id} isCompact isFlat style={{ marginBottom: "12px" }}>
              <CardHeader
                actions={{
                  actions: (
                    <Button
                      variant="link"
                      isDanger
                      isInline
                      onClick={() => removeFn(index)}
                    >
                      {t("amfaRemove")}
                    </Button>
                  ),
                }}
              >
                <CardTitle style={{ fontSize: "14px", fontWeight: 500 }}>
                  {t("amfaGroupOverride")}
                </CardTitle>
              </CardHeader>
              <CardBody>
                <div
                  style={{
                    display: "grid",
                    gridTemplateColumns: "repeat(3, minmax(0, 1fr))",
                    gap: "16px",
                    alignItems: "start",
                    marginBottom: "20px",
                  }}
                >
                  <div>
                    <div style={amfaFieldLabel}>{t("amfaGroup")}</div>
                    {formSelect(
                      `${key}.${index}.groupId`,
                      groupsOptions,
                      t("amfaSelectOption"),
                    )}
                  </div>
                  <div>
                    <div style={amfaFieldLabel}>{t("amfaStatusColumn")}</div>
                    {enableSwitch(`${key}.${index}.isDisabled`)}
                  </div>
                  <div>
                    <div style={amfaFieldLabel}>{t("amfaWeightColumn")}</div>
                    {weightSelect(`${key}.${index}.weight`)}
                  </div>
                </div>
                <div
                  style={{
                    display: "grid",
                    gridTemplateColumns: "1fr 1fr",
                    gap: "24px",
                  }}
                >
                  {listFields(key, index)}
                </div>
              </CardBody>
            </Card>
          );
        })}

        <Button
          variant="link"
          icon={<PlusCircleIcon />}
          onClick={() => appendFn(emptyGroup)}
          style={{ paddingLeft: 0, marginTop: "8px" }}
        >
          {t("amfaAddGroup")}
        </Button>
      </div>
    );
  };

  const editorFor = (key: string) => {
    switch (key) {
      case "ipAddress":
        return renderEditor("ipAddress", fields, append, remove, {
          isDisabled: "true",
          weight: "3",
          insertIPWhitelist: "",
          insertIPBlacklist: "",
          groupId: "",
        });
      case "operationSystem":
        return renderEditor(
          "operationSystem",
          operationSystemFields,
          appendOperationSystem,
          removeOperationSystem,
          { isDisabled: "true", weight: "3", insertOSWhitelist: "", insertOSBlacklist: "", groupId: "" },
        );
      case "dateTime":
        return renderEditor("dateTime", dateTimeFields, appendDataTime, removeDataTime, {
          isDisabled: "true",
          weight: "2",
          startTimeWhitelist: "",
          endTimeWhitelist: "",
          startTimeBlacklist: "",
          endTimeBlacklist: "",
          groupId: "",
        });
      case "geoLoc":
        return renderEditor("geoLoc", geoLocFields, appendGeoLoc, removeGeoLoc, {
          isDisabled: "true",
          weight: "3",
          countriesWhitelist: [],
          countriesBlacklist: [],
          groupId: "",
        });
      case "vpnMask":
        return renderEditor("vpnMask", vpnMaskFields, appendVpnMask, removeVpnMask, {
          isDisabled: "true",
          weight: "3",
          insertVpnWhitelist: "",
          insertVpnBlacklist: "",
          groupId: "",
        });
      case "inActiveAcc":
        return renderEditor(
          "inActiveAcc",
          inActiveAccFields,
          appendInActiveAcc,
          removeInActiveAcc,
          { isDisabled: "true", weight: "3", groupId: "" },
        );
      default:
        return null;
    }
  };
  // The weights below, and those of new group overrides above, are the engine's
  // own defaults (DEFAULT_DECISION_PARAMS), so a signal the engine sends no row
  // for shows, and saves, what the engine would use anyway.
  const methods = useForm<AuthConfigSuper>({
      defaultValues: {
        necessaryParameters: {
          adaptiveToggle: false,
          adaptiveAuthEndpoint: "",
          fallbackRisk: DEFAULT_FALLBACK_RISK,
          notifyUsersRiskyLogin: true,
        },
        client: {
          isDisabled: "true",
          weight: "3",
        },
        ipAddress: [
          {
            isDisabled: "true",
            weight: "3",
            insertIPWhitelist: "",
            insertIPBlacklist: "",
          },
        ],
        device: {
          isDisabled: "true",
          weight: "3",
        },
        operationSystem: [
          {
            isDisabled: "true",
            weight: "3",
            insertOSWhitelist: "",
            insertOSBlacklist: "",
          },
        ],
        browserWindow: {
          isDisabled: "true",
          weight: "3",
        },
        dateTime: [
          {
            isDisabled: "true",
            weight: "2",
            startTimeWhitelist: "",
            endTimeWhitelist: "",
            startTimeBlacklist: "",
            endTimeBlacklist: "",
          },
        ],
        riskTypeClass: {
          isDisabled: "true",
          weight: "2",
        },
        timeInterval: {
          isDisabled: "true",
          weight: "2",
        },
        geoLoc: [
          {
            isDisabled: "true",
            weight: "3",
            countriesWhitelist: countryOptions,
            countriesBlacklist: countryOptions,
          },
        ],
        clientLanguage: {
          isDisabled: "true",
          weight: "3",
        },
        screenResolution: {
          isDisabled: "true",
          weight: "3",
        },
        vpnMask: [
          {
            isDisabled: "true",
            weight: "3",
            insertVpnWhitelist: "",
            insertVpnBlacklist: "",
          },
        ],
        inActiveAcc: [
          {
            isDisabled: "true",
            weight: "3",
            inactiveDays: 0,
          },
        ],
        concurrentSession: {
          isDisabled: "true",
          weight: "3",
        },
        loginFailure: {
          isDisabled: "true",
          weight: "3",
        },
        recentAccountChange: {
          isDisabled: "true",
          weight: "3",
        },
        geoClusterLabel: {
          isDisabled: "true",
          weight: "3",
        },
        impossibleTravel: {
          isDisabled: "true",
          weight: "3",
        },
      },
    });
  const { register, control, handleSubmit, setValue, getValues } = methods;

  const { fields, append, remove, replace } = useFieldArray({
    name: "ipAddress",
    control,
  });
  const {
    fields: operationSystemFields,
    append: appendOperationSystem,
    remove: removeOperationSystem,
    replace: replaceOperationSystem,
  } = useFieldArray({
    name: "operationSystem",
    control,
  });

  const {
    fields: geoLocFields,
    append: appendGeoLoc,
    remove: removeGeoLoc,
    replace: replaceGeoLoc,
  } = useFieldArray({
    name: "geoLoc",
    control,
  });

  const {
    fields: vpnMaskFields,
    append: appendVpnMask,
    remove: removeVpnMask,
    replace: replaceVpnMask,
  } = useFieldArray({
    name: "vpnMask",
    control,
  });

  const {
    fields: inActiveAccFields,
    append: appendInActiveAcc,
    remove: removeInActiveAcc,
    replace: replaceInActiveAcc,
  } = useFieldArray({
    name: "inActiveAcc",
    control,
  });

  const {
    fields: dateTimeFields,
    append: appendDataTime,
    remove: removeDataTime,
    replace: replaceDataTime,
  } = useFieldArray({
    name: "dateTime",
    control,
  });

  const arrayReplace: Record<string, (items: any[]) => void> = {
    ipAddress: replace,
    operationSystem: replaceOperationSystem,
    geoLoc: replaceGeoLoc,
    vpnMask: replaceVpnMask,
    inActiveAcc: replaceInActiveAcc,
    dateTime: replaceDataTime,
  };
  const enable = useWatch({
    control,
    name: "necessaryParameters.adaptiveToggle",
  });

  const getCountries = async () => {
    const url = `${adminClient.baseUrl}/realms/${adminClient.realmName}/amfa-api/countries`;
    try {
      const response = await fetch(url, {
        method: "GET",
        headers: {
          "Content-Type": "application/json",
        },
      });
      const jsonData = await response.json();
      const countryOptions = jsonData.map((country: Country) => ({
        label: country.name,
        value: country.name,
      }));
      setCountryOptions(countryOptions);
    } catch (error) {
    }
  };

  const getGroups = async () => {
    const url = `${adminClient.baseUrl}/realms/${adminClient.realmName}/amfa-api/groups`;

    try {
      const response = await fetch(url, {
        method: "GET",
        headers: {
          "Content-Type": "application/json",
          ...getAuthorizationHeaders(await adminClient.getAccessToken()),
        },
      });
      if (!response.ok) {
        console.error("Network response was not ok");
        return;
      }
      const jsonGroupsData = await response.json();
      const groupsOptions = jsonGroupsData.map((group: Group) => ({
        label: group.name,
        value: group.id,
      }));
      setGroupOptions(groupsOptions);
    } catch (error) {
      console.error("Error geting groups:", error);
    }
  };

  const getCountryNamesFromCodes = (
    codes: string[]
  ): string[] => {
    const lookupOptions = fallbackCountries.map((c: Country) => ({
      label: c.name,
      value: c.code,
    }));

    const codeToNameMap = Object.fromEntries(
      lookupOptions.map(opt => [opt.value, opt.label])
    );

    return codes.map(code => codeToNameMap[code] || code);
  };

  const fetchData = async () => {
    const url = `${adminClient.baseUrl}/realms/${adminClient.realmName}/amfa-api/fetchAdaptiveMFAParameters`;
    try {
      const response = await fetch(url, {
        method: "GET",
        headers: {
          "Content-Type": "application/json",
          ...getAuthorizationHeaders(await adminClient.getAccessToken()),
        },
      });
      if (!response.ok) {
        // The page then looked normal while showing values
        // that were never the realm's, and saving would overwrite the real config
        // with them. Surface it and block saving instead.
        setConfigLoadFailed(true);
        addError(
          "amfaLoadError",
          new Error(`HTTP ${response.status}: ${await response.text()}`),
        );
        return false;
      }
      const jsonData = await response.json();
      loadedEngine.current.signals = canonicalSettings(jsonData);
      console.log("Response from BE:", jsonData);
  
      if (Array.isArray(jsonData)) {
        const parameterMap: Record<
          string,
          keyof Omit<AuthConfigSuper, "necessaryParameters">
        > = {
          client: "client",
          ip_address: "ipAddress",
          device: "device",
          operating_system: "operationSystem",
          browser: "browserWindow",
          date_time: "dateTime",
          event_cluster_label: "riskTypeClass",
          time_interval: "timeInterval",
          country_name: "geoLoc",
          system_language: "clientLanguage",
          screen_resolution: "screenResolution",
          anonymous_detection: "vpnMask",
          inactive_account: "inActiveAcc",
          concurrent_session: "concurrentSession",
          login_failure: "loginFailure",
          recent_account_change: "recentAccountChange",
          geolocation_cluster_label: "geoClusterLabel",
          impossible_travel: "impossibleTravel",
        };
  
        // Group parameters by parameter_name
        const paramsByName: Record<string, any[]> = {};
        
        // Group all parameters by name
        jsonData.forEach(param => {
          const name = param.parameter_name;
          if (!paramsByName[name]) {
            paramsByName[name] = [];
          }
          paramsByName[name].push(param);
        });
  
        // Process each parameter group
        Object.entries(paramsByName).forEach(([paramName, paramList]) => {
          // Sort to prioritize non-default realm_id
          paramList.sort((a, b) => {
            if (a.realm_id === "default" && b.realm_id !== "default") return 1;
            if (a.realm_id !== "default" && b.realm_id === "default") return -1;
            return 0;
          });
  
          const key = parameterMap[paramName];
          
          if (key) {
            if (
              key === "ipAddress" ||
              key === "operationSystem" ||
              key === "dateTime" ||
              key === "geoLoc" ||
              key === "vpnMask" ||
              key === "inActiveAcc"
            ) {
              // Get the highest priority realm_id
              const highestPriorityRealmId = paramList[0].realm_id;
              
              // Filter to get only params with the highest priority realm_id
              const highestPriorityParams = paramList.filter(
                p => p.realm_id === highestPriorityRealmId
              );
              
              // Create a map to store unique items by group_id
              const itemsByGroupId = new Map();
              
              // Process each parameter to create items for each unique group_id
              highestPriorityParams.forEach(param => {
                const groupId = param.group_id || "default";
                let item;
                
                switch (key) {
                  case "ipAddress":
                    item = {
                      isDisabled: param.disabled.toString(),
                      weight: param.weight.toString(),
                      insertIPWhitelist: param.whitelist && param.whitelist.length > 0
                        ? param.whitelist.join("##")
                        : "",
                      insertIPBlacklist: param.blacklist && param.blacklist.length > 0
                        ? param.blacklist.join("##")
                        : "",
                      groupId: groupId,
                    };
                    break;
                  case "operationSystem":
                    item = {
                      isDisabled: param.disabled.toString(),
                      weight: param.weight.toString(),
                      insertOSWhitelist: fromListEntries(param.whitelist),
                      insertOSBlacklist: fromListEntries(param.blacklist),
                      groupId: groupId,
                    };
                    break;
                  case "dateTime":
                    const dateTimeValuesWhitelist = param.whitelist && param.whitelist.length > 0
                      ? param.whitelist[0].split("-")
                      : ["", ""];
                    const dateTimeValuesBlacklist = param.blacklist && param.blacklist.length > 0
                      ? param.blacklist[0].split("-")
                      : ["", ""];
                    item = {
                      isDisabled: param.disabled.toString(),
                      weight: param.weight.toString(),
                      startTimeWhitelist: dateTimeValuesWhitelist[0],
                      endTimeWhitelist: dateTimeValuesWhitelist[1],
                      startTimeBlacklist: dateTimeValuesBlacklist[0],
                      endTimeBlacklist: dateTimeValuesBlacklist[1],
                      groupId: groupId,
                    };
                    break;
                  case "geoLoc":
                    item = {
                      isDisabled: param.disabled.toString(),
                      weight: param.weight.toString(),
                      countriesWhitelist: getCountryNamesFromCodes(param.whitelist || []),
                      countriesBlacklist: getCountryNamesFromCodes(param.blacklist || []),
                      groupId: groupId,
                    };
                    break;
                  case "vpnMask":
                    item = {
                      isDisabled: param.disabled.toString(),
                      weight: param.weight.toString(),
                      insertVpnWhitelist: fromListEntries(param.whitelist),
                      insertVpnBlacklist: fromListEntries(param.blacklist),
                      groupId: groupId,
                    };
                    break;
                  case "inActiveAcc":
                    item = {
                      isDisabled: param.disabled.toString(),
                      weight: param.weight.toString(),
                      // Only the default row carries a threshold; group override
                      // rows legitimately have none, and the field is not
                      // rendered for them.
                      inactiveDays: Number(param.inactive_days ?? 0),
                      groupId: groupId,
                    };
                    break;
                }
                
                // Add the item to our map if it's valid
                if (item) {
                  itemsByGroupId.set(groupId, item);
                }
              });
              
              // Convert map values to array and set the form value.
              // Use the field array's replace() so the controlled rows
              // (switch, weight, lists) re-sync; setValue on the whole array
              // does not refresh useFieldArray's rendered fields.
              if (itemsByGroupId.size > 0) {
                // Row 0 is rendered as the realm-default scope and rows 1+ as
                // group overrides, but the API returns rows in arbitrary
                // order - pin the "default" group to index 0 so overrides
                // never render (and later save) as the realm default.
                const arrayValue = Array.from(itemsByGroupId.values()).sort(
                  (a: any, b: any) =>
                    (a.groupId === "default" ? 0 : 1) -
                    (b.groupId === "default" ? 0 : 1),
                );
                const replaceFn = arrayReplace[key];
                if (replaceFn) {
                  replaceFn(arrayValue);
                } else {
                  setValue(key, arrayValue);
                }
                // Force-sync each leaf so the row controls that bind to
                // `${key}.${i}.*` directly (switch, weight, lists) reflect the
                // fetched values; replace() alone does not always re-render
                // those standalone controllers.
                arrayValue.forEach((it: any, i: number) => {
                  Object.entries(it).forEach(([fk, fv]) => {
                    setValue(`${key}.${i}.${fk}` as any, fv as any);
                  });
                });
              }
            } else {
              // For non-array fields, set each leaf so the bound controls
              // (switch, weight) re-render reliably.
              const param = paramList[0];
              setValue(`${key}.isDisabled` as any, param.disabled.toString());
              setValue(`${key}.weight` as any, param.weight.toString());
            }
          }
        });
      }
      return true;
    } catch (error) {
      console.error("Error fetching data:", error);
      setConfigLoadFailed(true);
      addError("amfaLoadError", error);
      return false;
    }
  };

  const getScoringConfig = async () => {
    const url = `${adminClient.baseUrl}/realms/${adminClient.realmName}/amfa-api/fetchScoringConfig`;
    try {
      const response = await fetch(url, {
        method: "GET",
        headers: {
          ...getAuthorizationHeaders(await adminClient.getAccessToken()),
        },
      });
      if (response.ok) {
        const data = await response.json();
        loadedEngine.current.scoring = canonicalJson(data);
        savedScoring.current = data
          ? { mode: data.mode, bias: data.bias, thresholds: data.thresholds }
          : {};
        if (data) {
          setScoringMode(data.mode || "weight");
          setScoringBias(data.bias !== null && data.bias !== undefined ? String(data.bias) : "");
          setScoringThresholds(
            Array.isArray(data.thresholds) ? data.thresholds.join(", ") : "",
          );
        }
        return true;
      } else {
        // The scoring fields feed the save payload too, so an unnoticed failure
        // here would write the default "weight" mode over the realm's real
        // scoring config on the next save.
        setConfigLoadFailed(true);
        addError(
          "amfaLoadError",
          new Error(`HTTP ${response.status}: ${await response.text()}`),
        );
        return false;
      }
    } catch (error) {
      console.error("Error fetching scoring config:", error);
      setConfigLoadFailed(true);
      addError("amfaLoadError", error);
      return false;
    }
  };

  useEffect(() => {
    // The realm attributes come first: they hold the switch, and a save writes
    // them back from the form, so saving after they failed to load would put the
    // defaults in their place. The load catches its own errors.
    void updateParameters().finally(() => setRealmLoaded(true));
    getCountries();
    getGroups();
  }, []);

  useEffect(() => {
    if (!realmLoaded || engineLoad.current === "loading") {
      return;
    }
    // Nothing to load while AMFA is off, for a realm without an endpoint, or
    // when the settings are already in the form. A load that failed is tried
    // again the next time the switch is turned on.
    if (
      realmLoadFailed ||
      !enable ||
      !storedEndpoint ||
      engineLoad.current === "loaded"
    ) {
      setConfigLoading(false);
      return;
    }
    engineLoad.current = "loading";
    // A save compares with what this load reads, never with an earlier one.
    loadedEngine.current = {};
    setConfigLoading(true);
    setConfigLoadFailed(false);
    // The load sets only what the engine sends, and an engine without config
    // for the realm sends no scoring. After an endpoint change the form would
    // then show the old engine's values as the new one's, and the next Save
    // would write them there, so the form starts from its defaults.
    methods.reset(
      {
        ...methods.formState.defaultValues,
        necessaryParameters: getValues("necessaryParameters"),
      },
      { keepDefaultValues: true },
    );
    setScoringMode("weight");
    setScoringBias("");
    setScoringThresholds("");
    // Both loads catch their own errors. The state is settled in finally, so
    // even an error here cannot leave the load running and Save disabled.
    let loaded = false;
    void Promise.all([fetchData(), getScoringConfig()])
      .then(([settingsLoaded, scoringLoaded]) => {
        savedSignals.current = buildSignalsPayload(getValues());
        loaded = settingsLoaded && scoringLoaded;
      })
      .catch((error) =>
        console.error("Error loading the AMFA settings:", error),
      )
      .finally(() => {
        engineLoad.current = loaded ? "loaded" : "failed";
        if (!loaded) {
          setConfigLoadFailed(true);
        }
        setConfigLoading(false);
      });
  }, [realmLoaded, enable, storedEndpoint]);

  async function updateParameters() {
    try {
      const realmRep = await adminClient.realms.findOne({ realm });
      // findOne answers a missing realm with nothing rather than an error.
      if (!realmRep) {
        throw new Error(`Realm "${realm}" could not be read`);
      }
      loadedRealm.current = amfaRealmValues(realmRep.attributes);

      // The same rule as the login (the plugin's AdaptiveAuthUtils
      // .isSwitchedOff): only an explicit "false" is off. A realm without the
      // switch is on: its login steps ask the engine, or, with no endpoint,
      // apply the fallback level or deny. Such a realm may have lost its AMFA
      // attributes to an admin REST update, and showing it off would hide that
      // its logins step up; shown on, the page asks for the endpoint.
      const toggle = String(realmRep?.attributes?.adaptiveToggle ?? "")
        .trim()
        .toLowerCase();
      const endpoint = String(
        realmRep?.attributes?.adaptiveAuthEndpoint ?? "",
      ).trim();
      setValue("necessaryParameters.adaptiveToggle", toggle !== "false");
      setStoredEndpoint(endpoint);
      setValue(
        "necessaryParameters.adaptiveAuthEndpoint",
        realmRep?.attributes?.adaptiveAuthEndpoint || "",
      );
      setValue(
        "necessaryParameters.fallbackRisk",
        effectiveFallbackRisk(realmRep?.attributes?.fallbackRisk),
      );
      setValue(
        "necessaryParameters.notifyUsersRiskyLogin",
        realmRep?.attributes?.notifyUsersRiskyLogin === "true" ||
        realmRep?.attributes?.notifyUsersRiskyLogin === true ||
        false
      );

    } catch (error) {
      console.error("Error retrieving realmRep:", error);
      setConfigLoadFailed(true);
      setRealmLoadFailed(true);
      addError("amfaLoadError", error);
    }
  }

  /* The IP list the last save was refused for, and its invalid entries */
  const [ipError, setIpError] = useState<{
    index: number;
    list: "allow" | "deny";
    ips: string;
  } | null>(null);

  /* Function to validate if the whitelists/blacklists of IP adrresses are valid */
  const validateIpsBlacklistWhitelist = (ipAddress: any, index: number): boolean => {
    // Cleaning the error state
    setIpError(null);

    // Validate if a string is a valid ipv4 or ipv6
    function isValidIP(ip: string): boolean {
      const ipv4Regex = /^(25[0-5]|2[0-4]\d|1\d{2}|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d{2}|[1-9]?\d)){3}$/;
      const ipv6Regex = /^(([0-9a-fA-F]{1,4}):){7}([0-9a-fA-F]{1,4})$/;
      return ipv4Regex.test(ip) || ipv6Regex.test(ip);
    }
  
    // Extracting the whitelist/blacklist from string
    const whitelist = ipAddress.insertIPWhitelist
      ? ipAddress.insertIPWhitelist.split("##").map((ip: string) => ip.trim())
      : [];
  
    const blacklist = ipAddress.insertIPBlacklist
      ? ipAddress.insertIPBlacklist.split("##").map((ip: string) => ip.trim())
      : [];
  
    // Extracting the invalid ips
    const invalidWhitelist = whitelist.filter((ip: string) => !isValidIP(ip));
    const invalidBlacklist = blacklist.filter((ip: string) => !isValidIP(ip));
  
    // If there are invalid ips in the blacklist/whitelist, 
    // show an error, sets the index of the list in the error state and return false
    // Use addAlert (not addError): addError treats its first argument as an
    // i18n key passed to t(), and a dynamic message containing ':' and '.'
    // (namespace/key separators in i18next) mis-parses into a blank toast - so
    // the save was blocked with no visible error. addAlert renders the message
    // verbatim as a danger toast.
    // An empty row is named, so the message never ends in a blank.
    const named = (ips: string[]) =>
      ips.map((ip) => (ip === "" ? t("amfaEmptyEntry") : ip)).join(", ");
    if (invalidWhitelist.length > 0) {
      addAlert(`Invalid IPs on allow list: ${named(invalidWhitelist)}`, AlertVariant.danger);
      setIpError({ index, list: "allow", ips: named(invalidWhitelist) });
      return false;
    } else if (invalidBlacklist.length > 0) {
      addAlert(`Invalid IPs on deny list: ${named(invalidBlacklist)}`, AlertVariant.danger);
      setIpError({ index, list: "deny", ips: named(invalidBlacklist) });
      return false;
    }
  
    return true;
  };
  

  // Each group-scoped signal saves one parameter row per group: row 0 is the
  // realm default and every override needs a group of its own. An override with
  // no group would save as a second "default" row, and a group picked twice
  // writes two rows for it; either pushes that group past the engine's parameter
  // count, and the engine rejects the whole save.
  const validateUniqueGroups = (data: AuthConfigSuper): boolean => {
    for (const { key, label } of ARRAY_SIGNALS) {
      const rows = (data as any)[key] as { groupId?: string }[] | undefined;
      if (!Array.isArray(rows)) continue;

      const seen = new Set<string>();
      for (let index = 0; index < rows.length; index++) {
        const rawGroupId = rows[index].groupId;
        if (index > 0 && !rawGroupId) {
          addAlert(t("amfaGroupMissing", { section: t(label) }), AlertVariant.danger);
          return false;
        }
        const groupId = rawGroupId || "default";
        if (seen.has(groupId)) {
          const groupName =
            (groupsOptions as { label: string; value: string }[]).find(
              (g) => g.value === groupId,
            )?.label || groupId;
          addAlert(
            t("amfaGroupDuplicate", { section: t(label), group: groupName }),
            AlertVariant.danger,
          );
          return false;
        }
        seen.add(groupId);
      }
    }
    return true;
  };

  // The risk-signal payload for updateAdaptiveMFAParameters, built from form
  // values. Also used on load, to keep what a failed save writes back.
  const buildSignalsPayload = (data: AuthConfigSuper) => {
    const parameterNames = [
      { key: "client", name: "client" },
      { key: "ipAddress", name: "ip_address" },
      { key: "device", name: "device" },
      { key: "operationSystem", name: "operating_system" },
      { key: "browserWindow", name: "browser" },
      { key: "dateTime", name: "date_time" },
      { key: "riskTypeClass", name: "event_cluster_label" },
      { key: "timeInterval", name: "time_interval" },
      { key: "geoLoc", name: "country_name" },
      { key: "clientLanguage", name: "system_language" },
      { key: "screenResolution", name: "screen_resolution" },
      { key: "vpnMask", name: "anonymous_detection" },
      { key: "inActiveAcc", name: "inactive_account" },
      { key: "concurrentSession", name: "concurrent_session" },
      { key: "loginFailure", name: "login_failure" },
      { key: "recentAccountChange", name: "recent_account_change" },
      { key: "geoClusterLabel", name: "geolocation_cluster_label" },
      { key: "impossibleTravel", name: "impossible_travel" },
    ];

    return {
      parameters: parameterNames.flatMap(({ key, name }) => {
        if (
          key === "ipAddress" ||
          key === "operationSystem" ||
          key === "dateTime" ||
          key === "geoLoc" ||
          key === "vpnMask" ||
          key === "inActiveAcc"
        ) {
          return (data as any)[key].map((entry: any, entryIndex: number) => {
            const row: any = {
              realm_id: realm,
              disabled: entry.isDisabled,
              weight: entry.weight,
              parameter_name: name,
              // The form field is camelCase `groupId`; the old snake_case
              // read was always undefined, mislabeling every row "default".
              group_id: entry.groupId || "default",
              blacklist: [],
              whitelist: [],
            };
            // The dormancy threshold is realm-level, so only the default-scope row
            // carries it, and only when it is a usable positive integer. Empty, 0,
            // negative and NaN are all omitted, which is how "unset, use the server
            // default" reaches the engine.
            // Clamped to a sane upper bound (100 years): the input has no max
            // attribute enforced (PatternFly's Form renders noValidate), and a
            // value beyond Java's Integer.MAX_VALUE makes Jackson reject the PUT
            // in the SPI, silently discarding the whole page's changes.
            if (key === "inActiveAcc" && entryIndex === 0) {
              const days = Number(entry.inactiveDays);
              if (Number.isFinite(days) && days >= 1) {
                const MAX_INACTIVE_DAYS = 36500; // 100 years
                row.inactive_days = Math.min(Math.floor(days), MAX_INACTIVE_DAYS);
              }
            }
            return row;
          });
        } else {
          return {
            realm_id: realm,
            disabled: (data as any)[key].isDisabled,
            weight: (data as any)[key].weight,
            parameter_name: name,
            group_id: "default",
            blacklist: [],
            whitelist: [],
          };
        }
      }),
      extraParameter: {
        osArray: data.operationSystem.map((os: any) => ({
          whitelist: toListEntries(os.insertOSWhitelist),
          blacklist: toListEntries(os.insertOSBlacklist),
          group_id: os.groupId,
        })),
        ipAddressArray: data.ipAddress.map((ipAddress: any) => ({
          whitelist: ipAddress.insertIPWhitelist
            ? ipAddress.insertIPWhitelist
                .split("##")
                .map((ip: string) => ip.trim())
            : [],
          blacklist: ipAddress.insertIPBlacklist
            ? ipAddress.insertIPBlacklist
                .split("##")
                .map((ip: string) => ip.trim())
            : [],
          group_id: ipAddress.groupId,
        })),

        timeArray: data.dateTime.map((dateTime: any) => ({
          whitelist:
            dateTime.startTimeWhitelist && dateTime.endTimeWhitelist
              ? [
                  `${dateTime.startTimeWhitelist}-${dateTime.endTimeWhitelist}`,
                ]
              : [],
          blacklist:
            dateTime.startTimeBlacklist && dateTime.endTimeBlacklist
              ? [
                  `${dateTime.startTimeBlacklist}-${dateTime.endTimeBlacklist}`,
                ]
              : [],
          group_id: dateTime.groupId,
        })),
        vpnMaskArray: data.vpnMask.map((vpnMask: any) => ({
          whitelist: toListEntries(vpnMask.insertVpnWhitelist),
          blacklist: toListEntries(vpnMask.insertVpnBlacklist),
          group_id: vpnMask.groupId,
        })),
        countryNameArray: data.geoLoc.map((geoLoc: any) => ({
          whitelist: geoLoc.countriesWhitelist
            ? geoLoc.countriesWhitelist
            : [],
          blacklist: geoLoc.countriesBlacklist
            ? geoLoc.countriesBlacklist
            : [],
          group_id: geoLoc.groupId,
        })),
      },
    };
  };

  // Checked before anything is written: the engine rejects thresholds that are not
  // three ascending values within [0, 1], and a rejection after the risk signals
  // were saved is exactly the half-applied save this page must not leave behind.
  const buildScoringPayload = (): ScoringPayload | null => {
    const payload: ScoringPayload = { mode: scoringMode };
    if (scoringMode !== "bayesian") {
      // Bias and thresholds only apply in bayesian mode, the only mode that
      // shows their fields. Keep what the engine holds instead of checking or
      // sending edits the admin can no longer see.
      const saved = savedScoring.current;
      if (saved?.bias !== null && saved?.bias !== undefined) {
        payload.bias = saved.bias;
      }
      if (saved?.thresholds !== null && saved?.thresholds !== undefined) {
        payload.thresholds = saved.thresholds;
      }
      return payload;
    }
    if (scoringBias.trim() !== "") {
      const bias = Number(scoringBias);
      if (!Number.isFinite(bias)) {
        addAlert(t("amfaScoringBiasInvalid"), AlertVariant.danger);
        return null;
      }
      payload.bias = bias;
    }
    if (scoringThresholds.trim() !== "") {
      const thresholds = scoringThresholds
        .split(",")
        .map((value) => (value.trim() === "" ? NaN : Number(value.trim())));
      const [low, mid, high] = thresholds;
      if (
        thresholds.length !== 3 ||
        !thresholds.every(Number.isFinite) ||
        !(0 <= low && low < mid && mid < high && high <= 1)
      ) {
        addAlert(t("amfaScoringThresholdsInvalid"), AlertVariant.danger);
        return null;
      }
      payload.thresholds = thresholds;
    }
    return payload;
  };

  // Sends one AMFA write and retries it once after a short pause. The SPI answers
  // every engine error with a 502, so a passing condition (the config write
  // limit, the config lock, an engine restart) cannot be told apart from a
  // rejection; one retry is cheap either way. `unsure` is set when a failed
  // attempt may still have been applied.
  //
  // The realm is the one the save started in. adminClient.realmName follows the
  // realm selector, so switching realms during a save would send the rest of it,
  // put-backs included, to the other realm.
  const writeAmfa = async (
    saveRealm: string,
    path: string,
    body: unknown,
  ): Promise<WriteResult> => {
    let failure = "";
    let unsure = false;
    for (let attempt = 0; attempt < 2; attempt++) {
      if (attempt > 0) {
        await new Promise((resolve) => setTimeout(resolve, AMFA_WRITE_RETRY_DELAY_MS));
      }
      try {
        const response = await fetch(
          `${adminClient.baseUrl}/realms/${saveRealm}/amfa-api/${path}`,
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              ...getAuthorizationHeaders(await adminClient.getAccessToken()),
            },
            body: JSON.stringify(body),
          },
        );
        if (response.ok) {
          return { failure: null, unsure: false };
        }
        failure = `HTTP ${response.status}: ${await response.text()}`;
      } catch (error) {
        failure = error instanceof Error ? error.message : String(error);
      }
      unsure = unsure || !isRefusal(failure);
    }
    return { failure, unsure };
  };

  // Writes back, newest first, what a failed save may have changed, and words the
  // outcome so the admin knows whether anything is left half saved. `unsureStep`
  // is the failed write itself when it may have been applied anyway.
  const undoSave = async (
    saveRealm: string,
    reason: string,
    steps: ("signals" | "scoring")[],
    writeLimited = false,
    unsureStep: "signals" | "scoring" | null = null,
  ): Promise<string> => {
    const notRestored: ("signals" | "scoring")[] = [];
    for (const step of steps) {
      const previous = step === "signals" ? savedSignals.current : savedScoring.current;
      const { failure } =
        previous === null
          ? { failure: "nothing to restore" }
          : await writeAmfa(
              saveRealm,
              step === "signals" ? "updateAdaptiveMFAParameters" : "updateScoringConfig",
              previous,
            );
      if (failure) {
        notRestored.push(step);
      }
    }
    if (notRestored.length === 0) {
      return (
        t("amfaSavePutBack", { reason }) +
        (writeLimited ? ` ${t("amfaSaveWaitRetry")}` : "")
      );
    }
    const parts = t(
      notRestored.length === 2
        ? "amfaSavePartBoth"
        : notRestored[0] === "signals"
          ? "amfaSavePartSignals"
          : "amfaSavePartScoring",
    );
    return (
      t(
        unsureStep !== null && notRestored.includes(unsureStep)
          ? "amfaSaveNotPutBackUnsure"
          : "amfaSaveNotPutBack",
        { reason, parts },
      ) + ` ${t(writeLimited ? "amfaSaveWaitFinish" : "amfaSaveFinish")}`
    );
  };

  // A save that changes the endpoint writes the realm settings only, then loads
  // the settings from the new endpoint (see onSubmit).
  const endpointField = useWatch({
    control,
    name: "necessaryParameters.adaptiveAuthEndpoint",
  });
  const endpointChanged = (endpointField ?? "").trim() !== storedEndpoint;

  // Saving is blocked while the form may hold defaults instead of real values:
  // the whole form when switched on, and even the switch when the realm itself
  // could not be read. Correcting the endpoint stays possible, since that save
  // sends none of the form's other values.
  const saveBlocked =
    configLoadFailed && (realmLoadFailed || (enable && !endpointChanged));

  // The engine's settings and scoring config as they are now, in the form the
  // load stored them, or null when they could not be read.
  const readEngineNow = async (
    saveRealm: string,
  ): Promise<EngineSnapshot | null> => {
    const read = async (path: string) => {
      const response = await fetch(
        `${adminClient.baseUrl}/realms/${saveRealm}/amfa-api/${path}`,
        {
          headers: getAuthorizationHeaders(await adminClient.getAccessToken()),
        },
      );
      if (!response.ok) {
        throw new Error(`HTTP ${response.status}`);
      }
      return response.json();
    };
    try {
      const [signals, scoring] = await Promise.all([
        read("fetchAdaptiveMFAParameters"),
        read("fetchScoringConfig"),
      ]);
      return {
        signals: canonicalSettings(signals),
        scoring: canonicalJson(scoring),
      };
    } catch (error) {
      console.error("Error reading the AMFA settings again:", error);
      return null;
    }
  };

  // Called before a save writes anything. True when the save must stop because
  // what it would write changed since the page loaded it: the named realm
  // attributes, read from `current`, and, when the save writes the engine's
  // settings, those too. Nothing is written then, and the page asks for a
  // reload, so an older view never replaces newer settings unnoticed.
  const stopForChangesElsewhere = async (
    saveRealm: string,
    current: { attributes?: Record<string, any> } | undefined,
    names: readonly AmfaRealmAttribute[],
    engine: boolean,
  ): Promise<boolean> => {
    const now = amfaRealmValues(current?.attributes);
    const loaded = loadedRealm.current;
    let changed = !loaded || names.some((name) => now[name] !== loaded[name]);
    if (!changed && engine) {
      const engineNow = await readEngineNow(saveRealm);
      const engineLoaded = loadedEngine.current;
      if (
        engineNow === null ||
        engineLoaded.signals === undefined ||
        engineLoaded.scoring === undefined
      ) {
        addAlert(t("amfaChangeCheckFailed"), AlertVariant.danger);
        return true;
      }
      changed =
        engineNow.signals !== engineLoaded.signals ||
        engineNow.scoring !== engineLoaded.scoring;
    }
    if (changed) {
      setChangedElsewhere(true);
    }
    return changed;
  };

  // Loads the realm's AMFA settings again, and through them the engine's, after
  // a save found them changed elsewhere. Saving stays off until it is done.
  const reloadSettings = () => {
    setChangedElsewhere(false);
    setConfigLoadFailed(false);
    setRealmLoadFailed(false);
    engineLoad.current = "idle";
    setConfigLoading(true);
    setRealmLoaded(false);
    void updateParameters().finally(() => setRealmLoaded(true));
  };

  const onSubmit = async (data: AuthConfigSuper) => {
    // Defence in depth behind the disabled Save button, which is what actually
    // prevents this today: browsers suppress implicit form submission while the
    // form's submit button is disabled, so pressing Enter does NOT reach here.
    // This guard exists for the day someone drops `isDisabled` or adds another
    // submit path, because overwriting live config with defaults is not
    // recoverable from this UI. Covered by the requestSubmit() test in
    // adaptive-mfa-errors.spec.ts, which is how the guard is reachable at all.
    if (configLoading) {
      return;
    }
    // Switching off only writes the switch, so a failed load of the settings
    // does not block it. A failed load of the realm does.
    const switchingOff = !data.necessaryParameters.adaptiveToggle;
    if (saveBlocked) {
      addError("amfaLoadError", new Error(t("amfaSaveBlockedLoadFailed")));
      return;
    }
    if (savingNow.current) {
      return;
    }
    savingNow.current = true;
    setSaving(true);
    const saveRealm = realm;
    // Set once this save writes to the engine. If it then does not finish, the
    // engine may keep some of its writes, and Save again must compare with
    // them, not with the settings the page loaded.
    let wroteEngine = false;
    let engineReadAfterSave = false;
    try {
      if (switchingOff) {
        // Only the realm's switch is written, on a fresh read of the realm: the
        // hidden settings are neither checked nor sent, the engine's config
        // write limit is not used, and it works while the engine is down.
        const current = await adminClient.realms.findOne({ realm: saveRealm });
        if (!current) {
          throw new Error(`Realm "${saveRealm}" could not be read`);
        }
        // Only the switch is written, so only the switch has to be unchanged.
        if (
          await stopForChangesElsewhere(
            saveRealm,
            current,
            ["adaptiveToggle"],
            false,
          )
        ) {
          return;
        }
        const attributes = { ...current.attributes, adaptiveToggle: false };
        await adminClient.realms.update(
          { realm: saveRealm },
          { ...current, attributes },
        );
        // Only the switch was checked and written. The form still holds the
        // other values as the page loaded them, so those stay what a later
        // save compares with.
        const loaded = loadedRealm.current;
        if (loaded) {
          loadedRealm.current = {
            ...loaded,
            adaptiveToggle: amfaRealmValues(attributes).adaptiveToggle,
          };
        }
        addAlert(t("amfaSwitchedOff"), AlertVariant.success);
        return;
      }

      const endpoint = (
        data.necessaryParameters.adaptiveAuthEndpoint ?? ""
      ).trim();
      if (!endpoint) {
        addAlert(t("amfaEndpointRequired"), AlertVariant.danger);
        return;
      }
      if (!isHttpUrl(endpoint)) {
        addAlert(t("amfaEndpointInvalid"), AlertVariant.danger);
        return;
      }
      if (!isFallbackRisk(data.necessaryParameters.fallbackRisk)) {
        addAlert(t("amfaFallbackRiskInvalid"), AlertVariant.danger);
        return;
      }

      if (endpoint !== storedEndpoint) {
        // The risk signals and scoring are read and written through the
        // endpoint saved on the realm, so a new endpoint is saved on its own:
        // the realm settings only, and then the settings load from the new
        // engine. This is also how a wrong endpoint is corrected after its load
        // failed.
        const current = await adminClient.realms.findOne({ realm: saveRealm });
        if (!current) {
          throw new Error(`Realm "${saveRealm}" could not be read`);
        }
        // The engine's settings are not written: they load from the new
        // endpoint after this save.
        if (
          await stopForChangesElsewhere(
            saveRealm,
            current,
            AMFA_REALM_ATTRIBUTES,
            false,
          )
        ) {
          return;
        }
        const attributes = {
          ...current.attributes,
          adaptiveAuthEndpoint: endpoint,
          adaptiveToggle: true,
          fallbackRisk: data.necessaryParameters.fallbackRisk,
          notifyUsersRiskyLogin: data.necessaryParameters.notifyUsersRiskyLogin,
        };
        await adminClient.realms.update(
          { realm: saveRealm },
          { ...current, attributes },
        );
        loadedRealm.current = amfaRealmValues(attributes);
        addAlert(
          t(storedEndpoint ? "amfaEndpointChanged" : "amfaEndpointSaved"),
          AlertVariant.success,
        );
        engineLoad.current = "idle";
        setConfigLoadFailed(false);
        setStoredEndpoint(endpoint);
        return;
      }

      // Validating the whitelists/blacklist ip inputs
      for (let index = 0; index < data.ipAddress.length; index++) {
        const ipAddress = data.ipAddress[index];
        if (!validateIpsBlacklistWhitelist(ipAddress, index)) {
          return false;
        }
      }

      if (!validateUniqueGroups(data)) {
        return false;
      }

      const scoringPayload = buildScoringPayload();
      if (!scoringPayload) {
        return false;
      }

      const realmRep = await adminClient.realms.findOne({ realm: saveRealm });
      if (
        await stopForChangesElsewhere(
          saveRealm,
          realmRep,
          AMFA_REALM_ATTRIBUTES,
          true,
        )
      ) {
        return;
      }
      const updatedAttributes = {
        ...realmRep,
        attributes: {
          // Merge with the existing attributes - replacing the map wholesale
          // silently destroys every non-AMFA realm attribute on each save
          // (frontendUrl, SCIM flags, custom attributes, ...).
          ...realmRep?.attributes,
          adaptiveAuthEndpoint: endpoint,
          adaptiveToggle: data.necessaryParameters.adaptiveToggle,
          fallbackRisk: data.necessaryParameters.fallbackRisk,
          notifyUsersRiskyLogin: data.necessaryParameters.notifyUsersRiskyLogin,
        },
      };
      const signalsPayload = buildSignalsPayload(data);

      // Engine first, realm attributes last: the attributes carry the AMFA toggle,
      // so AMFA is never switched on before the engine holds its config. When a
      // later write fails, the earlier ones are written back as they were, so a
      // save applies as a whole or not at all.
      wroteEngine = true;
      const signals = await writeAmfa(
        saveRealm,
        "updateAdaptiveMFAParameters",
        signalsPayload,
      );
      if (signals.failure) {
        const limited = isWriteLimited(signals.failure);
        const reason = limited
          ? t("amfaSaveWriteLimited")
          : t("amfaSaveSignalsFailed", { error: signals.failure });
        // Nothing earlier to put back. When the write may have been applied
        // anyway, say so rather than claim nothing changed.
        const finish = t(limited ? "amfaSaveWaitFinish" : "amfaSaveFinish");
        const retry = limited ? ` ${t("amfaSaveWaitRetry")}` : "";
        const message = signals.unsure
          ? `${t("amfaSaveNotConfirmed", { reason })} ${finish}`
          : t("amfaSaveNothingChanged", { reason }) + retry;
        throw limited ? new WriteLimitError(message) : new Error(message);
      }
      // Each write counts against the engine's config write limit, so an
      // unchanged scoring config is not sent again.
      const scoringChanged = !sameScoring(scoringPayload, savedScoring.current);
      if (scoringChanged) {
        const scoring = await writeAmfa(
          saveRealm,
          "updateScoringConfig",
          scoringPayload,
        );
        if (scoring.failure) {
          const limited = isWriteLimited(scoring.failure);
          const message = await undoSave(
            saveRealm,
            limited
              ? t("amfaSaveWriteLimited")
              : t("amfaSaveScoringFailed", { error: scoring.failure }),
            // A scoring write that may have been applied is put back too.
            scoring.unsure ? ["scoring", "signals"] : ["signals"],
            limited,
            scoring.unsure ? "scoring" : null,
          );
          throw limited ? new WriteLimitError(message) : new Error(message);
        }
      }
      try {
        await adminClient.realms.update(
          { realm: saveRealm },
          updatedAttributes,
        );
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        throw new Error(
          await undoSave(
            saveRealm,
            t("amfaSaveRealmFailed", { error: reason }),
            scoringChanged ? ["scoring", "signals"] : ["signals"],
          ),
        );
      }
      savedSignals.current = signalsPayload;
      savedScoring.current = scoringPayload;
      // What the next save compares with: the realm attributes as written, and
      // the engine's settings as it now answers them. If they cannot be read,
      // the next save says so instead of comparing with the old ones.
      loadedRealm.current = amfaRealmValues(updatedAttributes.attributes);
      loadedEngine.current = (await readEngineNow(saveRealm)) ?? {};
      engineReadAfterSave = true;

      addAlert("All the data are saved", AlertVariant.success);
    } catch (error) {
      if (error instanceof WriteLimitError) {
        addAlert(error.message, AlertVariant.danger);
        return;
      }
      // Pass the KEY, not t(key). addError does t(messageKey, { error }), so a
      // pre-translated string arrives as an unknown key and the {{error}} detail
      // never gets interpolated — which silently discarded the reason for the
      // failure. Every stock call site passes a bare key for this reason.
      addError("amfaError", error);
    } finally {
      if (wroteEngine && !engineReadAfterSave) {
        // As after a save that finished: the engine as it now answers. If it
        // cannot be read, the next save says so instead of comparing.
        loadedEngine.current = (await readEngineNow(saveRealm)) ?? {};
      }
      savingNow.current = false;
      setSaving(false);
    }
  };

  return (
    <FormProvider {...methods}>
    <Form
      isHorizontal
      onSubmit={handleSubmit(onSubmit)}
      style={{ maxWidth: "960px" }}
    >
      <FormGroup fieldId="adaptiveToggle" label={t("enabled")}>
        <Controller
          name="necessaryParameters.adaptiveToggle"
          defaultValue={true}
          control={control}
          render={({ field }) => (
            <Switch
              id="adaptiveToggle"
              label={t("on")}
              labelOff={t("off")}
              isChecked={field.value}
              onChange={field.onChange}
            />
          )}
        />
      </FormGroup>

      {enable && (
        <>
          <FormSection title={t("amfaGeneral")} titleElement="h2">
            <FormGroup
              label={t("adaptiveAuthApiEndpoint")}
              fieldId="adaptiveAuthApiEndpoint"
            >
              <TextInput
                id="adaptiveAuthApiEndpoint"
                data-testid="adaptiveAuthApiEndpoint"
                {...register("necessaryParameters.adaptiveAuthEndpoint", {
                  required: false,
                })}
              />
            </FormGroup>
            <FormGroup
              label={t("fallbackRiskLevel")}
              fieldId="necessaryParametersId"
              labelIcon={
                <HelpItem
                  helpText={t("fallbackRiskLevel")}
                  fieldLabelId="fallbackRiskLevel"
                />
              }
            >
              <Controller
                name="necessaryParameters.fallbackRisk"
                defaultValue={DEFAULT_FALLBACK_RISK}
                control={control}
                render={({ field }) => (
                  <TextInput
                    id="necessaryParametersId"
                    type="number"
                    min="1"
                    max="4"
                    value={field.value}
                    onChange={field.onChange}
                  />
                )}
              />
            </FormGroup>
            <FormGroup
              label={t("adaptiveNotifyLoginAttempt")}
              fieldId="adaptiveNotifyLoginAttempt"
            >
              <Controller
                name="necessaryParameters.notifyUsersRiskyLogin"
                defaultValue={true}
                control={control}
                render={({ field }) => (
                  <Switch
                    id="adaptiveNotifyLoginAttempt"
                    label={t("on")}
                    labelOff={t("off")}
                    isChecked={field.value}
                    onChange={field.onChange}
                  />
                )}
              />
            </FormGroup>
          </FormSection>

          {!storedEndpoint && (
            <Alert
              variant="info"
              isInline
              isPlain
              title={t("amfaSetEndpointFirst")}
              data-testid="amfa-set-endpoint-first"
            />
          )}

          {storedEndpoint && (
          <>
          <FormSection title={t("amfaRiskSignals")} titleElement="h2">
            <Table variant="compact" aria-label={t("amfaRiskSignals")}>
              <Thead>
                <Tr>
                  <Th screenReaderText="expand" />
                  <Th width={50}>{t("amfaSignalColumn")}</Th>
                  <Th>{t("amfaStatusColumn")}</Th>
                  <Th>{t("amfaWeightColumn")}</Th>
                </Tr>
              </Thead>
              {SIMPLE_SIGNALS.map((s) => (
                <Tbody key={s.key}>
                  <Tr>
                    <Td />
                    <Td dataLabel={t("amfaSignalColumn")}>
                      {t(s.label)}{" "}
                      <HelpItem helpText={t(s.desc)} fieldLabelId={s.label} />
                    </Td>
                    <Td dataLabel={t("amfaStatusColumn")}>
                      {enableSwitch(`${s.key}.isDisabled`)}
                    </Td>
                    <Td dataLabel={t("amfaWeightColumn")}>
                      {weightSelect(`${s.key}.weight`)}
                    </Td>
                  </Tr>
                </Tbody>
              ))}
              {ARRAY_SIGNALS.map((s, i) => {
                const open = expandedSignals.includes(s.key);
                return (
                  <Tbody key={s.key} isExpanded={open}>
                    <Tr>
                      <Td
                        expand={{
                          rowIndex: i,
                          isExpanded: open,
                          onToggle: () => toggleSignal(s.key),
                          expandId: `${s.key}-expand`,
                        }}
                      />
                      <Td dataLabel={t("amfaSignalColumn")}>
                        {t(s.label)}{" "}
                        <HelpItem helpText={t(s.desc)} fieldLabelId={s.label} />
                      </Td>
                      <Td dataLabel={t("amfaStatusColumn")}>
                        {enableSwitch(`${s.key}.0.isDisabled`)}
                      </Td>
                      <Td dataLabel={t("amfaWeightColumn")}>
                        {weightSelect(`${s.key}.0.weight`)}
                      </Td>
                    </Tr>
                    <Tr isExpanded={open}>
                      <Td colSpan={4}>
                        <ExpandableRowContent>
                          {editorFor(s.key)}
                        </ExpandableRowContent>
                      </Td>
                    </Tr>
                  </Tbody>
                );
              })}
            </Table>
          </FormSection>

          <FormSection title={t("amfaScoring")} titleElement="h2">
            <FormGroup
              label={t("scoringMode")}
              fieldId="scoringMode"
              labelIcon={
                <HelpItem
                  helpText={t("adaptive-mfa-risk-scoring-description")}
                  fieldLabelId="scoringMode"
                />
              }
            >
              <FormSelect
                id="scoringMode"
                value={scoringMode}
                onChange={(_event, value) => setScoringMode(value)}
              >
                <FormSelectOption value="weight" label={t("scoringModeWeight")} />
                <FormSelectOption
                  value="bayesian"
                  label={t("scoringModeBayesian")}
                />
              </FormSelect>
            </FormGroup>
            {scoringMode === "bayesian" && (
              <>
                <FormGroup label={t("scoringBias")} fieldId="scoring-bias">
                  <TextInput
                    id="scoring-bias"
                    // Text, not number: a number input reports anything it cannot
                    // parse as empty, which would silently clear the stored bias
                    // instead of reaching the bias check.
                    type="text"
                    inputMode="decimal"
                    placeholder="-3.9"
                    value={scoringBias}
                    onChange={(_event, value) => setScoringBias(value)}
                  />
                </FormGroup>
                <FormGroup
                  label={t("scoringThresholds")}
                  fieldId="scoring-thresholds"
                >
                  <TextInput
                    id="scoring-thresholds"
                    placeholder="0.3, 0.6, 0.85"
                    value={scoringThresholds}
                    onChange={(_event, value) => setScoringThresholds(value)}
                  />
                </FormGroup>
              </>
            )}
          </FormSection>
          </>
          )}

        </>
      )}

      {changedElsewhere && (
        <Alert
          isInline
          variant={AlertVariant.warning}
          title={t("amfaChangedElsewhere")}
          data-testid="amfa-changed-elsewhere"
          actionLinks={
            <Button
              type="button"
              variant="link"
              isInline
              onClick={reloadSettings}
              data-testid="amfa-changed-elsewhere-reload"
            >
              {t("amfaReloadSettings")}
            </Button>
          }
        />
      )}

      <ActionGroup>
        <Button
          type="submit"
          variant="primary"
          isDisabled={
            configLoading || saveBlocked || saving || changedElsewhere
          }
          isLoading={saving}
          data-testid="amfa-save"
        >
          {t("save")}
        </Button>
        {/* A disabled button with no explanation is its own confusion, and the
            error alert has long since auto-dismissed by the time anyone looks. */}
        {saveBlocked && (
          <div
            data-testid="amfa-save-blocked"
            style={{
              fontSize: "13px",
              color: "var(--pf-v5-global--danger-color--100)",
              alignSelf: "center",
            }}
          >
            {t("amfaSaveBlockedLoadFailed")}
          </div>
        )}
      </ActionGroup>
    </Form>
    </FormProvider>
  );
}
