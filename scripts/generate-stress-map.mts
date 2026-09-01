// Generates a synthetic Forms map with an arbitrary number of host entries,
// for measuring how map artifacts scale with entry count.
//
//   node scripts/generate-stress-map.mts --hosts=50000 [--complexity=realistic]
//                                        [--seed=1] [--out=.stress]
//
// Output is laid out so that `scripts/build.mts` can consume it directly:
//
//   MAPS_ROOT=<out>/maps DIST_DIR=<out>/dist node scripts/build.mts
//
// The `realistic` and `heavy` presets draw from distributions measured against
// maps/forms/forms.jsonc, so generated entries carry pathnames, several forms
// per scope, category-appropriate field sets, selector alternatives, shadow
// boundary crossings, composite one-time-code fields, and null sentinels. That
// shape matters for size measurement: uniform templated entries compress far
// better than a real map does, which would understate artifact growth.
//
// Generation is deterministic for a given (hosts, complexity, seed) triple.
//
// The generated data is entirely fictitious. Host names use the IANA-reserved
// `.example` TLD, so no real site is named.

import {
  createWriteStream,
  cpSync,
  mkdirSync,
  rmSync,
  writeFileSync,
} from "fs";
import { once } from "events";
import { join } from "path";
import { constants as bufferConstants } from "buffer";
import { red, yellow, green, cyan } from "./utils.mts";

const SOURCE_SCHEMA = "maps/forms/forms.v1.schema.json";
const SCHEMA_VERSION = "1.0.0";
const DEFAULT_HOST_COUNT = 1000;
const DEFAULT_OUT_DIR = ".stress";
const DEFAULT_SEED = 1;

// V8 caps a single string at 2^29 - 24 UTF-16 code units (~512 MiB). The build
// reads the map source with `readFileSync(..., "utf-8")` and minifies with
// `JSON.stringify`, both of which materialize the whole map as one string, so a
// source past this ceiling fails with ERR_STRING_TOO_LONG before any map
// content is examined. The limit is a V8 constant; --max-old-space-size does
// not raise it.
//
// Generated output is ASCII, so code units and bytes coincide here.
const MAX_STRING_LENGTH = bufferConstants.MAX_STRING_LENGTH;

// Headroom for the JSONC wrapper and for the build's own copies of the string.
const SIZE_BUDGET_RATIO = 0.95;
const SIZE_BUDGET = Math.floor(MAX_STRING_LENGTH * SIZE_BUDGET_RATIO);

// Entries written before the running average is trusted for a projection.
const PROJECTION_SAMPLE = 500;

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

type ComplexityName = "low" | "realistic" | "heavy";

/** A discrete distribution as [value, relative weight] pairs. */
type Weighted<T> = [T, number][];

interface Profile {
  /** Hosts emitted as `null` (evaluated, deliberately irrelevant). */
  nullHostRate: number;
  /** How a host's forms are scoped. */
  scopeMix: { hostOnly: number; pathOnly: number; both: number };
  pathCount: Weighted<number>;
  /** Pathnames emitted as `null` rather than a forms array. */
  nullPathRate: number;
  formsPerScope: Weighted<number>;
  /** Extra optional fields added beyond a category's required set. */
  optionalFields: Weighted<number>;
  /** Alternative selectors per field. */
  alternatives: Weighted<number>;
  /** Ancestor combinators preceding a target compound. */
  ancestorDepth: Weighted<number>;
  /** Qualifiers (id/class/attribute) on a target compound. */
  qualifiers: Weighted<number>;
  categories: Weighted<string>;
  /** Selectors crossing a shadow boundary with `>>>`. */
  boundaryRate: number;
  /** oneTimeCode fields expressed as a composite per-digit sequence. */
  compositeRate: number;
  /** Forms carrying a `container`. */
  containerRate: number;
  /** Forms carrying an `actions` object. */
  actionRate: number;
  /** Forms carrying a second action alongside submit. */
  secondActionRate: number;
  /** Hosts keyed with a subdomain rather than the bare registrable name. */
  subdomainRate: number;
}

// ---------------------------------------------------------------------------
// Complexity presets
//
// `realistic` mirrors distributions measured against the curated map:
// 58% of hosts pathname-scoped (avg 1.9 pathnames, max 7), 1.27 forms per
// scope, 2.56 fields per form, 1.06 alternatives per field, ~65 character
// mean selector length, ~10% of selectors crossing a shadow boundary.
// `heavy` pushes each dimension toward the observed maxima.
// ---------------------------------------------------------------------------

const PROFILES: Record<ComplexityName, Profile> = {
  low: {
    nullHostRate: 0,
    scopeMix: { hostOnly: 1, pathOnly: 0, both: 0 },
    pathCount: [[1, 1]],
    nullPathRate: 0,
    formsPerScope: [[1, 1]],
    optionalFields: [[0, 1]],
    alternatives: [[1, 1]],
    ancestorDepth: [[1, 1]],
    qualifiers: [[1, 1]],
    categories: [["account-login", 1]],
    boundaryRate: 0,
    compositeRate: 0,
    containerRate: 1,
    actionRate: 1,
    secondActionRate: 0,
    subdomainRate: 0,
  },
  realistic: {
    nullHostRate: 0.02,
    scopeMix: { hostOnly: 0.42, pathOnly: 0.5, both: 0.08 },
    pathCount: [
      [1, 50],
      [2, 25],
      [3, 12],
      [4, 6],
      [5, 4],
      [7, 3],
    ],
    nullPathRate: 0.03,
    formsPerScope: [
      [1, 78],
      [2, 17],
      [3, 5],
    ],
    optionalFields: [
      [0, 55],
      [1, 30],
      [2, 12],
      [3, 3],
    ],
    alternatives: [
      [1, 92],
      [2, 5],
      [3, 2],
      [4, 1],
    ],
    ancestorDepth: [
      [0, 20],
      [1, 45],
      [2, 25],
      [3, 10],
    ],
    qualifiers: [
      [1, 45],
      [2, 40],
      [3, 15],
    ],
    categories: [
      ["account-login", 60],
      ["account-creation", 29],
      ["search", 6],
      ["signup", 2],
      ["address", 1],
      ["account-update", 1],
      ["account-recovery", 1],
    ],
    boundaryRate: 0.1,
    compositeRate: 0.2,
    containerRate: 1,
    actionRate: 0.98,
    secondActionRate: 0.1,
    subdomainRate: 0.15,
  },
  heavy: {
    nullHostRate: 0.01,
    scopeMix: { hostOnly: 0.15, pathOnly: 0.45, both: 0.4 },
    pathCount: [
      [3, 20],
      [4, 25],
      [5, 25],
      [6, 20],
      [7, 10],
    ],
    nullPathRate: 0.02,
    formsPerScope: [
      [1, 20],
      [2, 45],
      [3, 35],
    ],
    optionalFields: [
      [2, 25],
      [3, 30],
      [4, 25],
      [5, 20],
    ],
    alternatives: [
      [1, 30],
      [2, 35],
      [3, 20],
      [4, 15],
    ],
    ancestorDepth: [
      [1, 15],
      [2, 35],
      [3, 35],
      [4, 15],
    ],
    qualifiers: [
      [2, 30],
      [3, 45],
      [4, 25],
    ],
    categories: [
      ["account-login", 30],
      ["account-creation", 25],
      ["payment-card", 12],
      ["identity", 10],
      ["address", 10],
      ["account-update", 6],
      ["account-recovery", 4],
      ["search", 2],
      ["signup", 1],
    ],
    boundaryRate: 0.3,
    compositeRate: 0.6,
    containerRate: 1,
    actionRate: 1,
    secondActionRate: 0.5,
    subdomainRate: 0.35,
  },
};

// ---------------------------------------------------------------------------
// Vocabulary
//
// Ids embed the per-host token, mirroring real sites where ids are
// site-specific; classes and attribute predicates come from shared pools,
// mirroring the conventional names that recur across sites. That split is
// what makes the generated map's compressibility resemble a real one.
// ---------------------------------------------------------------------------

const SUBDOMAINS = ["login", "secure", "account", "my", "auth", "signin", "id"];

const SITE_WORDS = [
  "login",
  "signin",
  "auth",
  "account",
  "session",
  "member",
  "portal",
  "register",
  "checkout",
  "profile",
  "identity",
  "secure",
];

const CONTAINER_TAGS = ["form", "div", "section", "fieldset"];

/**
 * Tags used for ancestors above a form. `form` and `fieldset` are excluded so
 * generated chains do not imply a form nested inside another form.
 */
const ANCESTOR_TAGS = ["div", "section", "main"];

const CONTAINER_CLASSES = [
  "login-form",
  "signin-container",
  "auth-panel",
  "form-wrapper",
  "account-form",
  "credentials-block",
  "register-form",
  "checkout-form",
  "form-body",
  "card-panel",
];

const CONTAINER_ATTRIBUTES = [
  "[name='login']",
  "[name='signin']",
  "[action='/login']",
  "[action='/session/new']",
  "[action='/account/register']",
  "[method='post']",
  "[role='form']",
  "[data-testid='login-form']",
  "[data-component='auth-form']",
  "[aria-label='Sign in']",
];

const ANCESTOR_CLASSES = [
  "page-content",
  "app-shell",
  "layout-main",
  "auth-wrapper",
  "modal-body",
  "col-md-6",
  "form-container",
  "content-area",
];

const COMBINATORS = [" ", " > "];

/** Plausible `name` attribute values per field key. */
const FIELD_NAMES: Record<string, string[]> = {
  username: ["username", "user", "login", "userid", "loginId", "j_username"],
  email: [
    "email",
    "emailAddress",
    "email_address",
    "user_email",
    "login_email",
  ],
  password: ["password", "passwd", "pass", "j_password", "user_password"],
  newPassword: ["newPassword", "password1", "new_password", "createPassword"],
  oneTimeCode: ["otp", "code", "verificationCode", "securityCode"],
  fullName: ["fullName", "name", "full_name"],
  firstName: ["firstName", "fname", "given_name"],
  lastName: ["lastName", "lname", "family_name"],
  phone: ["phone", "phoneNumber", "tel", "mobile"],
  organization: ["company", "organization", "org"],
  streetAddress: ["street", "streetAddress", "address"],
  addressLine1: ["address1", "addressLine1", "street_address_1"],
  addressLine2: ["address2", "addressLine2", "street_address_2"],
  addressLevel1: ["state", "region", "province"],
  addressLevel2: ["city", "locality", "town"],
  postalCode: ["zip", "postalCode", "postcode"],
  country: ["country", "countryCode", "country_code"],
  birthdate: ["birthdate", "dob", "date_of_birth"],
  cardholderName: ["cardholderName", "ccName", "card_holder"],
  cardNumber: ["cardNumber", "ccNumber", "card_number"],
  cardExpirationMonth: ["expMonth", "ccExpMonth", "card_exp_month"],
  cardExpirationYear: ["expYear", "ccExpYear", "card_exp_year"],
  cardCvv: ["cvv", "cvc", "securityCode"],
  consentTerms: ["acceptTerms", "terms", "tos_accepted"],
  consentPrivacy: ["acceptPrivacy", "privacy", "privacy_accepted"],
  searchTerm: ["q", "query", "search", "searchTerm"],
};

/** Plausible `autocomplete` attribute values per field key. */
const FIELD_AUTOCOMPLETE: Record<string, string> = {
  username: "username",
  email: "email",
  password: "current-password",
  newPassword: "new-password",
  oneTimeCode: "one-time-code",
  fullName: "name",
  firstName: "given-name",
  lastName: "family-name",
  phone: "tel",
  organization: "organization",
  streetAddress: "street-address",
  addressLine1: "address-line1",
  addressLine2: "address-line2",
  addressLevel1: "address-level1",
  addressLevel2: "address-level2",
  postalCode: "postal-code",
  country: "country",
  birthdate: "bday",
  cardholderName: "cc-name",
  cardNumber: "cc-number",
  cardExpirationMonth: "cc-exp-month",
  cardExpirationYear: "cc-exp-year",
  cardCvv: "cc-csc",
};

/** `type` attribute per field key, where the field implies one. */
const FIELD_INPUT_TYPES: Record<string, string> = {
  email: "email",
  password: "password",
  newPassword: "password",
  phone: "tel",
  searchTerm: "search",
  consentTerms: "checkbox",
  consentPrivacy: "checkbox",
  consentUser: "checkbox",
};

/** Element the field is expected to be rendered as. */
const FIELD_TAGS: Record<string, string> = {
  country: "select",
  addressLevel1: "select",
  cardExpirationMonth: "select",
  cardExpirationYear: "select",
  streetAddress: "textarea",
};

/** Required and optional field keys per form category. */
const CATEGORY_FIELDS: Record<
  string,
  { required: string[]; optional: string[] }
> = {
  "account-login": {
    required: ["username", "password"],
    optional: ["email", "oneTimeCode", "consentUser"],
  },
  "account-creation": {
    required: ["email", "newPassword"],
    optional: [
      "username",
      "firstName",
      "lastName",
      "phone",
      "consentTerms",
      "consentPrivacy",
    ],
  },
  "account-recovery": {
    required: ["email"],
    optional: ["username", "oneTimeCode"],
  },
  "account-update": {
    required: ["email"],
    optional: ["firstName", "lastName", "phone", "organization"],
  },
  address: {
    required: ["addressLine1", "addressLevel2", "postalCode", "country"],
    optional: ["addressLine2", "addressLevel1", "organization", "fullName"],
  },
  identity: {
    required: ["fullName", "email"],
    optional: ["phone", "birthdate", "organization"],
  },
  "payment-card": {
    required: [
      "cardholderName",
      "cardNumber",
      "cardExpirationMonth",
      "cardExpirationYear",
      "cardCvv",
    ],
    optional: ["postalCode"],
  },
  search: { required: ["searchTerm"], optional: [] },
  signup: { required: ["email"], optional: ["consentTerms", "firstName"] },
};

/** Pathname segments, biased toward the categories they usually host. */
const CATEGORY_PATHS: Record<string, string[]> = {
  "account-login": ["/login", "/signin", "/account/login", "/auth/sign-in"],
  "account-creation": ["/register", "/signup", "/account/create", "/join"],
  "account-recovery": ["/forgot-password", "/account/recover", "/reset"],
  "account-update": ["/account/settings", "/profile/edit", "/account/security"],
  address: ["/checkout/shipping", "/account/addresses"],
  identity: ["/account/profile", "/onboarding/identity"],
  "payment-card": ["/checkout/payment", "/account/billing"],
  search: ["/search", "/results"],
  signup: ["/newsletter", "/subscribe"],
};

const ACTION_LABELS: Record<string, string[]> = {
  submit: ["Sign in", "Continue", "Submit", "Log in"],
  next: ["Next", "Continue"],
  previous: ["Back"],
  cancel: ["Cancel"],
  save: ["Save"],
  reset: ["Clear"],
};

const SECONDARY_ACTIONS = ["next", "cancel", "save", "previous"];

// ---------------------------------------------------------------------------
// Seeded randomness
// ---------------------------------------------------------------------------

/** mulberry32: small, fast, and adequate for shaping synthetic data. */
function createRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

class Picker {
  // Declared and assigned explicitly: Node's type-stripping loader does not
  // support TypeScript parameter properties.
  private readonly random: () => number;

  constructor(random: () => number) {
    this.random = random;
  }

  chance(probability: number): boolean {
    return this.random() < probability;
  }

  one<T>(items: readonly T[]): T {
    return items[Math.floor(this.random() * items.length)];
  }

  weighted<T>(distribution: Weighted<T>): T {
    const total = distribution.reduce((sum, [, weight]) => sum + weight, 0);
    let threshold = this.random() * total;
    for (const [value, weight] of distribution) {
      threshold -= weight;
      if (threshold < 0) {
        return value;
      }
    }
    return distribution[distribution.length - 1][0];
  }

  /** `count` distinct items, or all of them when `count` exceeds the pool. */
  sample<T>(items: readonly T[], count: number): T[] {
    const pool = [...items];
    const picked: T[] = [];
    while (picked.length < count && pool.length > 0) {
      picked.push(pool.splice(Math.floor(this.random() * pool.length), 1)[0]);
    }
    return picked;
  }
}

// ---------------------------------------------------------------------------
// Selector construction
//
// Every compound carries a tag anchor and at least one qualifier, no pseudos,
// and at most four combinators per boundary segment, so generated selectors
// satisfy scripts/lint-selectors.mts as well as the schema.
// ---------------------------------------------------------------------------

interface SelectorContext {
  picker: Picker;
  profile: Profile;
  token: string;
}

function ancestorCompound(context: SelectorContext, index: number): string {
  const { picker, token } = context;
  const tag = picker.one(ANCESTOR_TAGS);

  if (picker.chance(0.45)) {
    return `${tag}#${picker.one(SITE_WORDS)}-${index}-${token}`;
  }

  return `${tag}.${picker.one(ANCESTOR_CLASSES)}`;
}

function ancestorPrefix(context: SelectorContext): string {
  const depth = context.picker.weighted(context.profile.ancestorDepth);
  let prefix = "";

  for (let index = 0; index < depth; index++) {
    prefix +=
      ancestorCompound(context, index) + context.picker.one(COMBINATORS);
  }

  return prefix;
}

/**
 * Prepend a shadow host and `>>>` so the selector crosses a boundary. The
 * left side is a real host reference and the right side is the existing
 * target, which is what the boundary rules require.
 */
function withBoundary(context: SelectorContext, selector: string): string {
  const { picker, token } = context;
  const host = `div#${picker.one(SITE_WORDS)}-root-${token}`;
  return `${host} >>> ${selector}`;
}

function containerSelector(context: SelectorContext, variant: number): string {
  const { picker, profile, token } = context;
  const tag = picker.chance(0.7) ? "form" : picker.one(CONTAINER_TAGS);
  const qualifierCount = picker.weighted(profile.qualifiers);
  let compound = tag;

  if (picker.chance(0.6)) {
    compound += `#${picker.one(SITE_WORDS)}-form-${token}`;
  }
  if (qualifierCount > 1) {
    compound += `.${picker.one(CONTAINER_CLASSES)}`;
  }
  if (tag !== "form") {
    // A container that is not a `form` element needs an explicit role, or the
    // selector linter flags it as not anchoring on a form.
    compound += "[role='form']";
  } else if (qualifierCount > 2 || !compound.includes("#")) {
    compound += picker.one(CONTAINER_ATTRIBUTES);
  }
  if (variant > 0) {
    compound += `[data-variant='${variant}']`;
  }

  const selector = ancestorPrefix(context) + compound;

  return picker.chance(profile.boundaryRate)
    ? withBoundary(context, selector)
    : selector;
}

function fieldSelector(
  context: SelectorContext,
  fieldKey: string,
  variant: number,
): string {
  const { picker, profile, token } = context;
  const tag = FIELD_TAGS[fieldKey] ?? "input";
  const qualifierCount = picker.weighted(profile.qualifiers);
  let compound = tag;

  const names = FIELD_NAMES[fieldKey];
  if (names) {
    compound += `[name='${picker.one(names)}']`;
  } else {
    compound += `#${fieldKey}-${token}`;
  }

  const inputType = FIELD_INPUT_TYPES[fieldKey];
  if (inputType) {
    // Password type is load-bearing for the field's meaning, so it is always
    // present rather than sampled.
    if (inputType === "password" || qualifierCount > 1) {
      compound += `[type='${inputType}']`;
    }
  }
  if (qualifierCount > 2) {
    const autocomplete = FIELD_AUTOCOMPLETE[fieldKey];
    compound += autocomplete
      ? `[autocomplete='${autocomplete}']`
      : `#${fieldKey}-${token}`;
  }
  if (variant > 0) {
    compound += `[data-alt='${variant}']`;
  }

  const selector = ancestorPrefix(context) + compound;

  return picker.chance(profile.boundaryRate)
    ? withBoundary(context, selector)
    : selector;
}

function actionSelector(
  context: SelectorContext,
  actionKey: string,
  variant: number,
): string {
  const { picker, profile, token } = context;
  const qualifierCount = picker.weighted(profile.qualifiers);
  let compound = "button";

  if (picker.chance(0.5)) {
    compound += `#${actionKey}-${token}`;
  } else {
    compound += `[type='${actionKey === "submit" ? "submit" : "button"}']`;
  }
  if (qualifierCount > 1) {
    compound += `[data-testid='${actionKey}-button']`;
  }
  if (qualifierCount > 2) {
    compound += `[aria-label='${picker.one(ACTION_LABELS[actionKey])}']`;
  }
  if (variant > 0) {
    compound += `[data-alt='${variant}']`;
  }

  const selector = ancestorPrefix(context) + compound;

  return picker.chance(profile.boundaryRate)
    ? withBoundary(context, selector)
    : selector;
}

/**
 * Build `count` alternatives, discarding duplicates. The linter rejects
 * repeated strings within one array, and independently sampled variants can
 * collide.
 */
function distinctSelectors(
  count: number,
  build: (variant: number) => string,
): string[] {
  const selectors: string[] = [];
  const seen = new Set<string>();

  for (let variant = 0; variant < count; variant++) {
    const selector = build(variant);
    if (seen.has(selector)) {
      continue;
    }
    seen.add(selector);
    selectors.push(selector);
  }

  return selectors;
}

// ---------------------------------------------------------------------------
// Form construction
// ---------------------------------------------------------------------------

interface FormShape {
  category: string;
  container?: string[];
  fields: Record<string, (string | string[])[]>;
  actions?: Record<string, string[]>;
}

/**
 * A one-time code split across per-digit inputs, expressed as a composite
 * sequence: one ordered array standing for a single logical value.
 */
function compositeOneTimeCode(context: SelectorContext): string[] {
  const { picker, token } = context;
  const prefix = ancestorPrefix(context);
  const name = picker.one(FIELD_NAMES.oneTimeCode);
  const digits = 6;
  const selectors: string[] = [];

  for (let digit = 0; digit < digits; digit++) {
    selectors.push(`${prefix}input#${name}-${digit}-${token}`);
  }

  return selectors;
}

function buildForm(context: SelectorContext, category: string): FormShape {
  const { picker, profile } = context;
  const definition = CATEGORY_FIELDS[category];
  const optionalCount = picker.weighted(profile.optionalFields);
  const fieldKeys = [
    ...definition.required,
    ...picker.sample(definition.optional, optionalCount),
  ];

  // Keys are assigned in the order the curated map uses: category, container,
  // fields, actions.
  const form = { category } as FormShape;

  if (picker.chance(profile.containerRate)) {
    form.container = distinctSelectors(1, (variant) =>
      containerSelector(context, variant),
    );
  }

  const fields: FormShape["fields"] = {};
  for (const fieldKey of fieldKeys) {
    if (fieldKey === "oneTimeCode" && picker.chance(profile.compositeRate)) {
      fields[fieldKey] = [compositeOneTimeCode(context)];
      continue;
    }

    const alternativeCount = picker.weighted(profile.alternatives);
    fields[fieldKey] = distinctSelectors(alternativeCount, (variant) =>
      fieldSelector(context, fieldKey, variant),
    );
  }

  form.fields = fields;

  if (picker.chance(profile.actionRate)) {
    const actions: Record<string, string[]> = {
      submit: distinctSelectors(
        picker.weighted(profile.alternatives),
        (variant) => actionSelector(context, "submit", variant),
      ),
    };

    if (picker.chance(profile.secondActionRate)) {
      const secondary = picker.one(SECONDARY_ACTIONS);
      actions[secondary] = distinctSelectors(1, (variant) =>
        actionSelector(context, secondary, variant),
      );
    }

    form.actions = actions;
  }

  return form;
}

function buildForms(
  context: SelectorContext,
  primaryCategory: string,
): FormShape[] {
  const { picker, profile } = context;
  const count = picker.weighted(profile.formsPerScope);
  const forms: FormShape[] = [buildForm(context, primaryCategory)];

  for (let index = 1; index < count; index++) {
    forms.push(buildForm(context, picker.weighted(profile.categories)));
  }

  return forms;
}

// ---------------------------------------------------------------------------
// Host construction
// ---------------------------------------------------------------------------

type PathValue = { forms: FormShape[] } | null;

interface HostShape {
  forms?: FormShape[];
  pathnames?: Record<string, PathValue>;
}

function buildHostName(context: SelectorContext): string {
  const { picker, profile, token } = context;
  const word = picker.one(SITE_WORDS);
  const base = `${word}-${token}.example`;

  // `www.` keys draw a warning from validate-schemas.mts, so subdomains are
  // drawn from a pool that excludes it.
  return picker.chance(profile.subdomainRate)
    ? `${picker.one(SUBDOMAINS)}.${base}`
    : base;
}

function buildPathnames(context: SelectorContext): Record<string, PathValue> {
  const { picker, profile } = context;
  const count = picker.weighted(profile.pathCount);
  const pathnames: Record<string, PathValue> = {};
  let attempts = 0;

  while (Object.keys(pathnames).length < count && attempts < count * 5) {
    attempts++;
    const category = picker.weighted(profile.categories);
    const pathname = picker.one(CATEGORY_PATHS[category]);

    if (Object.hasOwn(pathnames, pathname)) {
      continue;
    }

    pathnames[pathname] = picker.chance(profile.nullPathRate)
      ? null
      : { forms: buildForms(context, category) };
  }

  return pathnames;
}

function buildHost(context: SelectorContext): HostShape {
  const { picker, profile } = context;
  const { hostOnly, pathOnly, both } = profile.scopeMix;

  const scopeChoice = picker.weighted<"hostOnly" | "pathOnly" | "both">([
    ["hostOnly", hostOnly],
    ["pathOnly", pathOnly],
    ["both", both],
  ]);

  const host: HostShape = {};

  if (scopeChoice !== "pathOnly") {
    host.forms = buildForms(context, picker.weighted(profile.categories));
  }
  if (scopeChoice !== "hostOnly") {
    host.pathnames = buildPathnames(context);
  }

  // A host entry must carry at least one property; an exhausted pathname
  // draw could otherwise leave `pathnames` empty.
  if (host.pathnames && Object.keys(host.pathnames).length === 0) {
    delete host.pathnames;
  }
  if (!host.forms && !host.pathnames) {
    host.forms = buildForms(context, picker.weighted(profile.categories));
  }

  return host;
}

// ---------------------------------------------------------------------------
// Arguments
// ---------------------------------------------------------------------------

interface Options {
  hostCount: number;
  outDir: string;
  complexity: ComplexityName;
  seed: number;
  allowOversize: boolean;
}

const USAGE =
  "Usage: generate-stress-map.mts [--hosts=<N>] [--complexity=low|realistic|heavy] [--seed=<N>] [--out=<dir>] [--allow-oversize]";

function parseArguments(argv: string[]): Options {
  const options: Options = {
    hostCount: DEFAULT_HOST_COUNT,
    outDir: DEFAULT_OUT_DIR,
    complexity: "realistic",
    seed: DEFAULT_SEED,
    allowOversize: false,
  };

  for (const argument of argv) {
    if (argument === "--allow-oversize") {
      options.allowOversize = true;
      continue;
    }

    const match = argument.match(/^--([a-z]+)=(.+)$/);
    const flag = match?.[1];
    const value = match?.[2];

    if (flag === "hosts" && /^\d+$/.test(value!)) {
      options.hostCount = parseInt(value!, 10);
      continue;
    }
    if (flag === "seed" && /^\d+$/.test(value!)) {
      options.seed = parseInt(value!, 10);
      continue;
    }
    if (flag === "out") {
      options.outDir = value!;
      continue;
    }
    if (flag === "complexity" && Object.hasOwn(PROFILES, value!)) {
      options.complexity = value as ComplexityName;
      continue;
    }

    console.error(red(`Unrecognized or malformed argument: ${argument}`));
    console.error(USAGE);
    process.exit(1);
  }

  if (options.hostCount < 1) {
    console.error(red("--hosts must be at least 1."));
    process.exit(1);
  }

  return options;
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

const { hostCount, outDir, complexity, seed, allowOversize } = parseArguments(
  process.argv.slice(2),
);
const profile = PROFILES[complexity];
const picker = new Picker(createRandom(seed));

const mapDir = join(outDir, "maps", "forms");

rmSync(outDir, { recursive: true, force: true });
mkdirSync(mapDir, { recursive: true });

// Build discovery keys off the schema file sitting beside the data file.
cpSync(SOURCE_SCHEMA, join(mapDir, "forms.v1.schema.json"));

const dataFile = join(mapDir, "forms.jsonc");
const stream = createWriteStream(dataFile, { encoding: "utf-8" });

let writtenLength = 0;

/** Write with backpressure so multi-hundred-MB outputs do not buffer in memory. */
async function write(chunk: string): Promise<void> {
  writtenLength += chunk.length;
  if (!stream.write(chunk)) {
    await once(stream, "drain");
  }
}

const formatMebibytes = (length: number): string =>
  `${(length / 1024 / 1024).toFixed(1)} MiB`;

/**
 * Abandon a map that the build could not read back, and say how large a run
 * would fit. Writing it out anyway only defers the failure to a much less
 * informative ERR_STRING_TOO_LONG inside `readFileSync`.
 */
function abortOversize(entriesWritten: number, projectedLength: number): never {
  const averagePerHost = writtenLength / entriesWritten;
  const affordableHosts = Math.floor(SIZE_BUDGET / averagePerHost);

  stream.destroy();
  rmSync(outDir, { recursive: true, force: true });

  console.error(
    red(
      `Projected source size ${formatMebibytes(projectedLength)} for ${hostCount.toLocaleString("en-US")} hosts at complexity=${complexity} ` +
        `exceeds the ${formatMebibytes(SIZE_BUDGET)} budget (${Math.round(SIZE_BUDGET_RATIO * 100)}% of V8's ${formatMebibytes(MAX_STRING_LENGTH)} maximum string length).`,
    ),
  );
  console.error(
    red(
      `scripts/build.mts reads the source with readFileSync(..., "utf-8") and minifies with JSON.stringify, ` +
        `so a source past that ceiling fails with ERR_STRING_TOO_LONG before any map content is examined.`,
    ),
  );
  console.error(
    `At ~${Math.round(averagePerHost).toLocaleString("en-US")} bytes per host, complexity=${complexity} fits about ` +
      `${affordableHosts.toLocaleString("en-US")} hosts. Lower --hosts, use a lighter --complexity, ` +
      `or pass --allow-oversize to generate it anyway.`,
  );
  process.exit(1);
}

/** Render a host entry indented to sit inside the `hosts` object. */
function renderEntry(hostName: string, value: HostShape | null): string {
  const body = JSON.stringify(value, null, 2)
    .split("\n")
    .map((line, index) => (index === 0 ? line : `    ${line}`))
    .join("\n");
  return `    ${JSON.stringify(hostName)}: ${body}`;
}

await write(`{
  "schemaVersion": ${JSON.stringify(SCHEMA_VERSION)},
  "hosts": {
`);

for (let index = 1; index <= hostCount; index++) {
  // The per-host token is embedded in every host name, so host keys are
  // unique by construction and need no collision tracking.
  const token = String(index).padStart(6, "0");
  const context: SelectorContext = { picker, profile, token };

  const hostName = buildHostName(context);
  const value = picker.chance(profile.nullHostRate) ? null : buildHost(context);
  const separator = index === hostCount ? "\n" : ",\n";

  await write(renderEntry(hostName, value) + separator);

  if (allowOversize) {
    continue;
  }

  // Projected from the running average rather than a hardcoded per-host
  // constant, so the check stays accurate as the presets change.
  if (index === PROJECTION_SAMPLE || index === hostCount) {
    const projectedLength = (writtenLength / index) * hostCount;
    if (projectedLength > SIZE_BUDGET) {
      abortOversize(index, projectedLength);
    }
  }

  // A projection can undershoot; stop as soon as the real size crosses.
  if (writtenLength > SIZE_BUDGET) {
    abortOversize(index, writtenLength);
  }
}

await write(`  }
}
`);

stream.end();
await once(stream, "close");

// Recorded so the measurement step can label its report with the parameters
// that produced the artifact.
writeFileSync(
  join(outDir, "generator.json"),
  JSON.stringify({ hostCount, complexity, seed }, null, 2) + "\n",
);

if (writtenLength > SIZE_BUDGET) {
  console.warn(
    yellow(
      `Warning: source is ${formatMebibytes(writtenLength)}, past the ${formatMebibytes(SIZE_BUDGET)} budget. ` +
        `scripts/build.mts will fail with ERR_STRING_TOO_LONG; --allow-oversize suppressed the guard.`,
    ),
  );
} else if (writtenLength > SIZE_BUDGET * 0.75) {
  console.warn(
    yellow(
      `Warning: source is ${formatMebibytes(writtenLength)}, within 25% of the ${formatMebibytes(SIZE_BUDGET)} budget. ` +
        `A modestly larger --hosts will exceed V8's maximum string length.`,
    ),
  );
}

console.log(
  green(
    `Wrote ${cyan(String(hostCount))} host entries (complexity=${cyan(complexity)}, seed=${cyan(String(seed))}, ${cyan(formatMebibytes(writtenLength))}) to ${cyan(dataFile)}\n` +
      `Build it with: MAPS_ROOT=${join(outDir, "maps")} DIST_DIR=${join(outDir, "dist")} node scripts/build.mts`,
  ),
);
