import {
  BlockfrostProvider,
  BrowserWallet,
  deserializeAddress,
  KoiosProvider,
  type NetworkInput,
  type UTxO,
} from "@meshsdk/core";
import {
  claimableAt,
  decodeSettings,
  decodeVaultDatum,
  findSettingsUtxo,
  lovelaceOf,
  protectedLovelace,
  type Heir,
  type SettingsRef,
  type VaultContract,
  type VaultCredential,
  type VaultDatum,
  VaultContract as Vault,
  vestingStart,
} from "vest-a11y-off-chain";

import { loadDeployment } from "./deployment.js";
import "./styles.css";

// ---------------------------------------------------------------------------
// Types and small helpers
// ---------------------------------------------------------------------------

type Network = "preview" | "preprod" | "mainnet";

type Deployment = {
  network: Network;
  settings: SettingsRef;
  vault: { scriptHash: string; address: string };
};

type Provider = KoiosProvider | BlockfrostProvider;

type VaultCard = {
  utxo: UTxO;
  datum: VaultDatum;
  balance: bigint;
};

const DAY_MS = 86_400_000;

const byId = <T extends HTMLElement>(id: string): T => {
  const node = document.getElementById(id);
  if (!node) throw new Error(`Falta el elemento #${id}`);
  return node as T;
};

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function formatAda(lovelace: bigint): string {
  const whole = lovelace / 1_000_000n;
  const fraction = (lovelace % 1_000_000n)
    .toString()
    .padStart(6, "0")
    .replace(/0+$/, "");
  const number = whole.toLocaleString("es-AR");
  return fraction ? `${number},${fraction} ADA` : `${number} ADA`;
}

function formatDate(ms: number): string {
  return new Intl.DateTimeFormat("es-AR", {
    dateStyle: "medium",
    timeStyle: "short",
  }).format(new Date(ms));
}

function shortHash(hash: string): string {
  return hash.length > 16 ? `${hash.slice(0, 8)}…${hash.slice(-6)}` : hash;
}

function parseAda(text: string): bigint | null {
  const match = /^(\d+)(?:[.,](\d{1,6}))?$/.exec(text.trim());
  if (!match) return null;
  const whole = BigInt(match[1]!);
  return whole * 1_000_000n + BigInt((match[2] ?? "").padEnd(6, "0"));
}

function parseDays(text: string): number | null {
  const value = Number(text);
  if (!Number.isFinite(value) || value < 0) return null;
  return Math.round(value);
}

function dateInputValue(ms: number): string {
  const local = new Date(ms - new Date(ms).getTimezoneOffset() * 60_000);
  return local.toISOString().slice(0, 16);
}

function credentialFromAddress(address: string): VaultCredential {
  const parsed = deserializeAddress(address);
  if (parsed.pubKeyHash) return { kind: "key", hash: parsed.pubKeyHash };
  if (parsed.scriptHash) return { kind: "script", hash: parsed.scriptHash };
  throw new Error(`La dirección no tiene una credencial de pago: ${address}`);
}

function addressMatchesNetwork(address: string, network: Network): boolean {
  const testnet = network !== "mainnet";
  return testnet ? address.startsWith("addr_test1") : address.startsWith("addr1");
}

function credentialLabel(credential: VaultCredential): string {
  const kind = credential.kind === "key" ? "llave" : "script";
  return `${kind} ${shortHash(credential.hash)}`;
}

// ---------------------------------------------------------------------------
// App state
// ---------------------------------------------------------------------------

let deployment: Deployment;
let provider: Provider;
let paused: boolean | null = null;
let wallet: BrowserWallet | null = null;
let walletAddress = "";
let walletKeyHash = "";
let contract: VaultContract | null = null;
let vaults: VaultCard[] = [];
let busy = false;

const statusRegion = byId<HTMLDivElement>("anuncio");
const errorRegion = byId<HTMLDivElement>("errores");

function announce(message: string): void {
  statusRegion.textContent = "";
  // A microtask lets a repeated message be announced again.
  queueMicrotask(() => {
    statusRegion.textContent = message;
  });
}

function showErrors(errors: string[]): void {
  errorRegion.replaceChildren();
  if (errors.length === 0) {
    errorRegion.hidden = true;
    return;
  }
  const title = document.createElement("h3");
  title.textContent =
    errors.length === 1 ? "Hay un problema" : `Hay ${errors.length} problemas`;
  const list = document.createElement("ul");
  for (const error of errors) {
    const item = document.createElement("li");
    item.textContent = error;
    list.append(item);
  }
  errorRegion.append(title, list);
  errorRegion.hidden = false;
  errorRegion.focus();
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

class ValidationError extends Error {
  readonly details: string[];
  constructor(details: string[]) {
    super(details.join(" "));
    this.name = "ValidationError";
    this.details = details;
  }
}

function setBusy(next: boolean, message?: string): void {
  busy = next;
  for (const button of document.querySelectorAll<HTMLButtonElement>("button")) {
    if (button.dataset.alwaysEnabled === "true") continue;
    if (next) {
      // Remember which buttons were disabled for their own reasons (no wallet,
      // protocol paused, nothing to claim) so finishing an action does not
      // re-enable them.
      button.dataset.wasDisabled = String(button.disabled);
      button.disabled = true;
    } else {
      button.disabled = button.dataset.wasDisabled === "true";
      delete button.dataset.wasDisabled;
    }
  }
  if (message) announce(message);
}

async function runAction(
  label: string,
  action: () => Promise<void>,
): Promise<void> {
  if (busy) return;
  showErrors([]);
  setBusy(true, `${label}…`);
  try {
    await action();
  } catch (error) {
    if (error instanceof ValidationError) {
      showErrors(error.details);
    } else {
      showErrors([`${label}: ${errorMessage(error)}`]);
    }
    announce(`${label}: no se pudo completar.`);
  } finally {
    setBusy(false);
    await refreshAll();
  }
}

// ---------------------------------------------------------------------------
// Deployment and provider
// ---------------------------------------------------------------------------

function parseDeployment(value: unknown): Deployment {
  if (typeof value !== "object" || value === null) {
    throw new Error("deployment.json no contiene un objeto");
  }
  const candidate = value as Partial<Deployment>;
  const network = candidate.network;
  if (network !== "preview" && network !== "preprod" && network !== "mainnet") {
    throw new Error("deployment.json no declara una red válida");
  }
  const settings = candidate.settings;
  if (
    !settings ||
    typeof settings.policyId !== "string" ||
    typeof settings.tokenName !== "string" ||
    typeof settings.address !== "string"
  ) {
    throw new Error("deployment.json no declara la instancia de Settings");
  }
  if (
    !candidate.vault ||
    typeof candidate.vault.address !== "string" ||
    typeof candidate.vault.scriptHash !== "string"
  ) {
    throw new Error("deployment.json no declara la dirección del cofre");
  }
  return {
    network,
    settings: {
      policyId: settings.policyId,
      tokenName: settings.tokenName,
      address: settings.address,
    },
    vault: {
      address: candidate.vault.address,
      scriptHash: candidate.vault.scriptHash,
    },
  };
}

function makeProvider(network: Network): Provider {
  const blockfrost = import.meta.env.VITE_BLOCKFROST_API_KEY?.trim();
  if (blockfrost) return new BlockfrostProvider(blockfrost);
  const token = import.meta.env.VITE_KOIOS_API_TOKEN?.trim() ?? "";
  // Koios sends no CORS header to http://127.0.0.1:5173, so go through the
  // same-origin proxy that vite.config.ts exposes (`just frontend` serves it).
  const koios = new KoiosProvider(
    `${window.location.origin}/koios/${network}/api/v1`,
  );
  const headers = (
    koios as unknown as {
      _axiosInstance?: {
        defaults?: {
          headers?: Record<string, unknown> & {
            common?: Record<string, unknown>;
          };
        };
      };
    }
  )._axiosInstance?.defaults?.headers;
  if (headers) {
    if (token) {
      headers.Authorization = `Bearer ${token}`;
    } else {
      // Mesh always sends `Authorization: Bearer undefined`. The public Koios
      // tier rejects an empty/bogus value with 403, so drop the header.
      delete headers.Authorization;
      delete headers.common?.Authorization;
    }
  }
  return koios;
}

function providerLabel(): string {
  if (import.meta.env.VITE_BLOCKFROST_API_KEY?.trim()) return "Blockfrost";
  const token = import.meta.env.VITE_KOIOS_API_TOKEN?.trim();
  return token ? "Koios (con token)" : "Koios (nivel público, sin clave)";
}

// ---------------------------------------------------------------------------
// Chain reads
// ---------------------------------------------------------------------------

async function refreshSettings(): Promise<void> {
  const node = byId<HTMLElement>("pausa");
  try {
    const utxo = await findSettingsUtxo(provider, deployment.settings);
    if (!utxo?.output.plutusData) {
      paused = null;
      node.textContent = "No se encontró la instancia de Settings en la cadena.";
      return;
    }
    paused = decodeSettings(utxo.output.plutusData).state.paused;
    node.textContent = paused
      ? "En pausa: no se pueden reclamar herencias ni retirar excedentes."
      : "Activo: los herederos pueden reclamar lo que ya se liberó.";
  } catch (error) {
    paused = null;
    node.textContent = `No se pudo leer el estado: ${errorMessage(error)}`;
  }
}

async function refreshVaults(): Promise<void> {
  const empty = byId<HTMLParagraphElement>("cofres-vacio");
  try {
    const utxos = await provider.fetchAddressUTxOs(deployment.vault.address);
    const cards: VaultCard[] = [];
    for (const utxo of utxos) {
      if (!utxo.output.plutusData) continue;
      try {
        cards.push({
          utxo,
          datum: decodeVaultDatum(utxo),
          balance: lovelaceOf(utxo),
        });
      } catch {
        // A foreign datum at the same address is not one of our vaults.
      }
    }
    cards.sort((a, b) => a.datum.deadline - b.datum.deadline);
    vaults = cards;
    empty.hidden = cards.length > 0;
    empty.textContent =
      cards.length > 0 ? "" : "Todavía no hay cofres en esta dirección.";
    renderVaults();
  } catch (error) {
    empty.hidden = false;
    empty.textContent = `No se pudo cargar la lista: ${errorMessage(error)}`;
  }
}

async function refreshAll(): Promise<void> {
  await Promise.allSettled([refreshSettings(), refreshVaults()]);
}

async function waitForTx(txHash: string, addresses: string[]): Promise<boolean> {
  const deadline = Date.now() + 120_000;
  while (Date.now() < deadline) {
    try {
      const utxos = await provider.fetchUTxOs(txHash);
      if (utxos.some((utxo) => addresses.includes(utxo.output.address))) {
        return true;
      }
    } catch {
      // The indexer returns 404 until the transaction is included.
    }
    await sleep(3_000);
  }
  return false;
}

// ---------------------------------------------------------------------------
// Wallet
// ---------------------------------------------------------------------------

async function connectWallet(id: string): Promise<void> {
  showErrors([]);
  setBusy(true, "Conectando la billetera…");
  try {
    const next = await BrowserWallet.enable(id);
    const networkId = await next.getNetworkId();
    if (networkId !== 0) {
      throw new Error(
        "La billetera está en Mainnet. Cambiala a Preprod antes de continuar.",
      );
    }
    const address = await next.getChangeAddress();
    if (!addressMatchesNetwork(address, deployment.network)) {
      throw new Error(
        `La dirección ${shortHash(address)} no pertenece a ${deployment.network}.`,
      );
    }
    wallet = next;
    walletAddress = address;
    walletKeyHash = deserializeAddress(address).pubKeyHash ?? "";
    contract = new Vault({
      provider,
      network: deployment.network as NetworkInput,
      wallet: next,
      settings: deployment.settings,
    });
    renderWallet();
    await refreshAll();
    announce("Billetera conectada.");
  } catch (error) {
    showErrors([`No se pudo conectar la billetera: ${errorMessage(error)}`]);
  } finally {
    setBusy(false);
  }
}

function renderWallet(): void {
  const list = byId<HTMLDivElement>("billeteras");
  const state = byId<HTMLDivElement>("billetera-conectada");
  const createButton = byId<HTMLButtonElement>("crear-boton");
  const requirement = byId<HTMLParagraphElement>("crear-requisito");

  if (!wallet) {
    state.hidden = true;
    createButton.disabled = true;
    requirement.hidden = false;
    return;
  }

  list.replaceChildren();
  state.hidden = false;
  state.replaceChildren();
  const title = document.createElement("strong");
  title.textContent = "Billetera conectada. ";
  const address = document.createElement("code");
  address.textContent = walletAddress;
  state.append(title, address);

  const balanceLine = document.createElement("span");
  balanceLine.id = "saldo-billetera";
  balanceLine.textContent = " Consultando el saldo…";
  state.append(balanceLine);

  createButton.disabled = false;
  requirement.hidden = true;

  const disconnect = document.createElement("button");
  disconnect.type = "button";
  disconnect.className = "secondary";
  disconnect.textContent = "Cambiar de billetera";
  disconnect.dataset.alwaysEnabled = "true";
  disconnect.addEventListener("click", () => {
    window.location.reload();
  });
  const actions = document.createElement("div");
  actions.className = "section-actions";
  actions.append(disconnect);
  state.append(actions);

  void wallet.getBalance().then((assets) => {
    const lovelace = assets.find((asset) => asset.unit === "lovelace");
    balanceLine.textContent = lovelace
      ? ` Saldo: ${formatAda(BigInt(lovelace.quantity))}.`
      : " Saldo: 0 ADA.";
  });
}

async function discoverWallets(): Promise<void> {
  const container = byId<HTMLDivElement>("billeteras");
  container.replaceChildren();
  const paragraph = document.createElement("p");
  paragraph.className = "hint";
  paragraph.textContent = "Buscando billeteras CIP-30 instaladas…";
  container.append(paragraph);

  let installed: { id: string; name: string }[] = [];
  try {
    installed = (await BrowserWallet.getAvailableWallets()).map((entry) => ({
      id: entry.id,
      name: entry.name,
    }));
  } catch {
    installed = BrowserWallet.getInstalledWallets().map((entry) => ({
      id: entry.id,
      name: entry.name,
    }));
  }

  container.replaceChildren();
  if (installed.length === 0) {
    const hint = document.createElement("p");
    hint.className = "hint";
    hint.append(
      "No se detectó ninguna billetera CIP-30. Instalá ",
      link("Lace", "https://www.lace.io/"),
      " o ",
      link("Eternl", "https://eternl.io/"),
      ", cambiala a Preprod y recargá esta página. También podés leer los cofres sin billetera.",
    );
    container.append(hint);
    return;
  }
  for (const entry of installed) {
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = `Conectar ${entry.name}`;
    button.addEventListener("click", () => {
      void connectWallet(entry.id);
    });
    container.append(button);
  }
}

function link(text: string, href: string): HTMLAnchorElement {
  const anchor = document.createElement("a");
  anchor.href = href;
  anchor.textContent = text;
  anchor.rel = "noreferrer";
  return anchor;
}

// ---------------------------------------------------------------------------
// Vault rendering
// ---------------------------------------------------------------------------

function isOwner(datum: VaultDatum): boolean {
  return (
    wallet !== null &&
    datum.owner.kind === "key" &&
    datum.owner.hash === walletKeyHash
  );
}

function myHeirIndexes(datum: VaultDatum): number[] {
  if (!wallet) return [];
  const indexes: number[] = [];
  datum.heirs.forEach((heir, index) => {
    if (heir.credential.kind === "key" && heir.credential.hash === walletKeyHash) {
      indexes.push(index);
    }
  });
  return indexes;
}

function vaultStatus(datum: VaultDatum, now: number): {
  text: string;
  tone: "ok" | "warn";
} {
  if (now <= datum.deadline) {
    return { text: "Activo", tone: "ok" };
  }
  if (now <= datum.deadline + datum.grace) {
    return { text: "Período de gracia", tone: "warn" };
  }
  return { text: "Herencia en curso", tone: "warn" };
}

function renderVaults(): void {
  const list = byId<HTMLDivElement>("lista-cofres");
  list.replaceChildren();
  const now = Date.now();
  for (const card of vaults) {
    list.append(renderVault(card, now));
  }
}

function renderVault(card: VaultCard, now: number): HTMLElement {
  const { utxo, datum, balance } = card;
  const article = document.createElement("article");
  article.className = "vault";
  article.setAttribute("aria-labelledby", `vault-${utxo.input.txHash}`);

  const head = document.createElement("div");
  head.className = "vault-head";
  const title = document.createElement("h3");
  title.id = `vault-${utxo.input.txHash}`;
  title.textContent = `Cofre ${shortHash(utxo.input.txHash)}#${utxo.input.outputIndex}`;
  const status = document.createElement("span");
  const state = vaultStatus(datum, now);
  status.className = `badge ${state.tone}`;
  status.textContent = state.text;
  head.append(title, status);
  article.append(head);

  const protectedAmount = protectedLovelace(datum);
  const surplus = balance > protectedAmount ? balance - protectedAmount : 0n;
  const facts = document.createElement("dl");

  addFact(facts, "Dueño", credentialLabel(datum.owner));
  addFact(facts, "Saldo del cofre", formatAda(balance));
  addFact(facts, "Protegido para herederos", formatAda(protectedAmount));
  addFact(facts, "Excedente disponible", formatAda(surplus));
  addFact(facts, "Fecha límite", formatDate(datum.deadline));
  addFact(facts, "Fin de la gracia", formatDate(datum.deadline + datum.grace));
  addFact(facts, "Vesting desde", formatDate(vestingStart(datum)));
  addFact(facts, "Vesting completo", formatDate(vestingStart(datum) + datum.release));
  article.append(facts);

  const table = document.createElement("table");
  const caption = document.createElement("caption");
  caption.textContent = "Herederos";
  table.append(caption);
  const thead = document.createElement("thead");
  const headRow = document.createElement("tr");
  for (const label of ["Heredero", "Parte", "Ya retirado", "Disponible ahora"]) {
    const th = document.createElement("th");
    th.scope = "col";
    th.textContent = label;
    headRow.append(th);
  }
  thead.append(headRow);
  const tbody = document.createElement("tbody");
  datum.heirs.forEach((heir, index) => {
    const row = document.createElement("tr");
    const who = document.createElement("th");
    who.scope = "row";
    who.textContent = `${index + 1}. ${credentialLabel(heir.credential)}`;
    const part = document.createElement("td");
    part.textContent = formatAda(heir.amount);
    const taken = document.createElement("td");
    taken.textContent = formatAda(datum.withdrawn[index] ?? 0n);
    const available = document.createElement("td");
    const claimable = claimableAt(datum, index, now);
    available.textContent =
      claimable > 0n ? formatAda(claimable) : "Nada nuevo todavía";
    row.append(who, part, taken, available);
    tbody.append(row);
  });
  table.append(thead, tbody);
  article.append(table);

  const actions = document.createElement("div");
  actions.className = "vault-actions";

  if (isOwner(datum) && contract) {
    actions.append(checkInForm(card));
    actions.append(topUpForm(card));
    if (surplus > 0n) actions.append(withdrawForm(card, surplus));
    actions.append(closeForm(card));
  }

  for (const index of myHeirIndexes(datum)) {
    const heir = datum.heirs[index]!;
    const claimable = claimableAt(datum, index, now);
    actions.append(claimForm(card, index, heir.amount, claimable));
  }

  if (actions.childElementCount === 0) {
    const hint = document.createElement("p");
    hint.className = "hint";
    hint.textContent =
      "Conectá la billetera del dueño o de un heredero para actuar sobre este cofre.";
    actions.append(hint);
  }
  article.append(actions);
  return article;
}

function addFact(list: HTMLDListElement, term: string, value: string): void {
  const wrapper = document.createElement("div");
  const dt = document.createElement("dt");
  dt.textContent = term;
  const dd = document.createElement("dd");
  dd.textContent = value;
  wrapper.append(dt, dd);
  list.append(wrapper);
}

function details(summary: string, form: HTMLElement): HTMLDetailsElement {
  const wrapper = document.createElement("details");
  const caption = document.createElement("summary");
  caption.textContent = summary;
  wrapper.append(caption, form);
  return wrapper;
}

function checkInForm(card: VaultCard): HTMLDetailsElement {
  const form = document.createElement("form");
  form.className = "action-form";
  const field = document.createElement("div");
  field.className = "field";
  const id = `checkin-${card.utxo.input.txHash}`;
  const label = document.createElement("label");
  label.htmlFor = id;
  label.textContent = "Nueva fecha límite";
  const input = document.createElement("input");
  input.id = id;
  input.type = "datetime-local";
  input.required = true;
  const latest = Date.now() + Math.max(DAY_MS, card.datum.maxHeartbeat) - 120_000;
  input.value = dateInputValue(latest);
  input.max = dateInputValue(Date.now() + card.datum.maxHeartbeat - 120_000);
  input.min = dateInputValue(Date.now() + 60_000);
  field.append(label, input);
  const button = document.createElement("button");
  button.type = "submit";
  button.textContent = "Hacer check-in";
  form.append(field, button);

  form.addEventListener("submit", (event) => {
    event.preventDefault();
    void runAction("Check-in", async () => {
      if (!contract) throw new Error("Conectá una billetera primero.");
      const when = new Date(input.value).getTime();
      if (!Number.isFinite(when)) throw new Error("Elegí una fecha válida.");
      if (when > Date.now() + card.datum.maxHeartbeat) {
        throw new Error(
          `La fecha límite no puede superar ${formatDate(
            Date.now() + card.datum.maxHeartbeat,
          )}.`,
        );
      }
      const built = await contract.checkIn(card.utxo, when);
      announce("Firmá el check-in en tu billetera…");
      await built.sign();
      await built.submit();
      announce(`Check-in enviado. Transacción ${built.txHash}.`);
      const confirmed = await waitForTx(built.txHash, [deployment.vault.address]);
      announce(
        confirmed
          ? "Check-in confirmado. La fecha límite se extendió."
          : "Check-in enviado. Puede tardar unos minutos en confirmarse.",
      );
    });
  });
  return details("Hacer check-in", form);
}

function topUpForm(card: VaultCard): HTMLDetailsElement {
  const form = document.createElement("form");
  form.className = "action-form";
  const field = document.createElement("div");
  field.className = "field";
  const id = `topup-${card.utxo.input.txHash}`;
  const label = document.createElement("label");
  label.htmlFor = id;
  label.textContent = "ADA a añadir";
  const input = document.createElement("input");
  input.id = id;
  input.type = "number";
  input.min = "1";
  input.step = "0.000001";
  input.value = "10";
  input.required = true;
  field.append(label, input);
  const button = document.createElement("button");
  button.type = "submit";
  button.textContent = "Añadir ADA";
  form.append(field, button);

  form.addEventListener("submit", (event) => {
    event.preventDefault();
    void runAction("Añadir ADA", async () => {
      if (!contract) throw new Error("Conectá una billetera primero.");
      const amount = parseAda(input.value);
      if (amount === null || amount <= 0n) throw new Error("Ingresá ADA válido.");
      const built = await contract.topUp(card.utxo, amount);
      await built.sign();
      await built.submit();
      announce(`Aporte enviado. Transacción ${built.txHash}.`);
      await waitForTx(built.txHash, [deployment.vault.address]);
    });
  });
  return details("Añadir ADA al cofre", form);
}

function withdrawForm(card: VaultCard, surplus: bigint): HTMLDetailsElement {
  const form = document.createElement("form");
  form.className = "action-form";
  const field = document.createElement("div");
  field.className = "field";
  const id = `withdraw-${card.utxo.input.txHash}`;
  const label = document.createElement("label");
  label.htmlFor = id;
  label.textContent = "ADA a retirar (excedente)";
  const input = document.createElement("input");
  input.id = id;
  input.type = "number";
  input.min = "1";
  input.step = "0.000001";
  input.value = "1";
  input.required = true;
  field.append(label, input);
  const button = document.createElement("button");
  button.type = "submit";
  button.textContent = "Retirar excedente";
  form.append(field, button);
  if (paused === true) {
    button.disabled = true;
    const note = document.createElement("p");
    note.className = "hint";
    note.textContent =
      "El protocolo está en pausa; no se puede retirar el excedente.";
    form.append(note);
  }

  form.addEventListener("submit", (event) => {
    event.preventDefault();
    void runAction("Retirar excedente", async () => {
      if (!contract) throw new Error("Conectá una billetera primero.");
      const amount = parseAda(input.value);
      if (amount === null || amount <= 0n) throw new Error("Ingresá ADA válido.");
      if (amount > surplus) {
        throw new Error(`El excedente disponible es ${formatAda(surplus)}.`);
      }
      const built = await contract.ownerWithdraw(card.utxo, amount);
      await built.sign();
      await built.submit();
      announce(`Retiro enviado. Transacción ${built.txHash}.`);
      await waitForTx(built.txHash, [deployment.vault.address, walletAddress]);
    });
  });
  return details("Retirar el excedente", form);
}

function closeForm(card: VaultCard): HTMLDetailsElement {
  const form = document.createElement("form");
  form.className = "action-form";
  const note = document.createElement("p");
  note.className = "hint";
  note.textContent =
    "Cerrar devuelve todo el saldo al dueño y termina el cofre. Solo se puede " +
    "hacer dentro del período de gracia.";
  const label = document.createElement("label");
  const check = document.createElement("input");
  check.type = "checkbox";
  check.required = true;
  label.append(check, " Entiendo que el cofre se cierra y los herederos ya no podrán reclamar.");
  const button = document.createElement("button");
  button.type = "submit";
  button.className = "danger";
  button.textContent = "Cerrar el cofre";
  form.append(note, label, button);

  form.addEventListener("submit", (event) => {
    event.preventDefault();
    void runAction("Cerrar el cofre", async () => {
      if (!contract) throw new Error("Conectá una billetera primero.");
      const built = await contract.close(card.utxo);
      await built.sign();
      await built.submit();
      announce(`Cierre enviado. Transacción ${built.txHash}.`);
      await waitForTx(built.txHash, [walletAddress]);
    });
  });
  return details("Cerrar el cofre", form);
}

function claimForm(
  card: VaultCard,
  index: number,
  entitlement: bigint,
  claimable: bigint,
): HTMLDetailsElement {
  const form = document.createElement("form");
  form.className = "action-form";
  const note = document.createElement("p");
  note.className = "hint";
  if (claimable > 0n) {
    note.textContent = `Tu parte es ${formatAda(entitlement)}; ya podés reclamar ${formatAda(
      claimable,
    )}.`;
  } else {
    note.textContent = `Tu parte es ${formatAda(
      entitlement,
    )}; todavía no hay una nueva porción liberada.`;
  }
  const button = document.createElement("button");
  button.type = "submit";
  button.textContent = "Reclamar mi parte";
  button.disabled = claimable <= 0n || paused === true;
  form.append(note, button);
  if (paused === true) {
    const pauseNote = document.createElement("p");
    pauseNote.className = "hint";
    pauseNote.textContent =
      "El protocolo está en pausa; el reclamo se habilita al reanudar.";
    form.append(pauseNote);
  }

  form.addEventListener("submit", (event) => {
    event.preventDefault();
    void runAction("Reclamar herencia", async () => {
      if (!contract) throw new Error("Conectá una billetera primero.");
      const built = await contract.claim(card.utxo, index, walletAddress);
      await built.sign();
      await built.submit();
      announce(`Reclamo enviado. Transacción ${built.txHash}.`);
      await waitForTx(built.txHash, [deployment.vault.address, walletAddress]);
    });
  });
  return details(`Reclamar como heredero ${index + 1}`, form);
}

// ---------------------------------------------------------------------------
// Create form
// ---------------------------------------------------------------------------

function heirRow(address = "", amount = ""): HTMLDivElement {
  const row = document.createElement("div");
  row.className = "heir-row";

  const addressField = document.createElement("div");
  addressField.className = "field";
  const addressId = `heredero-${crypto.randomUUID()}`;
  const addressLabel = document.createElement("label");
  addressLabel.htmlFor = addressId;
  addressLabel.textContent = "Dirección del heredero";
  const addressInput = document.createElement("input");
  addressInput.id = addressId;
  addressInput.name = "heredero-direccion";
  addressInput.type = "text";
  addressInput.placeholder = "addr_test1…";
  addressInput.autocomplete = "off";
  addressInput.spellcheck = false;
  addressInput.required = true;
  addressInput.value = address;
  addressField.append(addressLabel, addressInput);

  const amountField = document.createElement("div");
  amountField.className = "field";
  const amountId = `heredero-monto-${crypto.randomUUID()}`;
  const amountLabel = document.createElement("label");
  amountLabel.htmlFor = amountId;
  amountLabel.textContent = "ADA para esta persona";
  const amountInput = document.createElement("input");
  amountInput.id = amountId;
  amountInput.name = "heredero-monto";
  amountInput.type = "number";
  amountInput.min = "1";
  amountInput.step = "0.000001";
  amountInput.required = true;
  amountInput.value = amount;
  amountField.append(amountLabel, amountInput);

  const remove = document.createElement("button");
  remove.type = "button";
  remove.className = "secondary small";
  remove.textContent = "Quitar";
  remove.addEventListener("click", () => {
    const container = row.parentElement;
    if (!container) return;
    const rows = container.querySelectorAll(".heir-row");
    if (rows.length === 1) {
      showErrors(["El cofre necesita al menos un heredero."]);
      return;
    }
    row.remove();
    const first = container.querySelector<HTMLInputElement>(
      'input[name="heredero-direccion"]',
    );
    first?.focus();
  });

  row.append(addressField, amountField, remove);
  return row;
}

function addHeirRow(address = "", amount = ""): void {
  byId<HTMLDivElement>("herederos").append(heirRow(address, amount));
}

function readHeirs(): Heir[] {
  const rows = byId<HTMLDivElement>("herederos").querySelectorAll<HTMLElement>(
    ".heir-row",
  );
  const heirs: Heir[] = [];
  const errors: string[] = [];
  rows.forEach((row, index) => {
    const address = row
      .querySelector<HTMLInputElement>('input[name="heredero-direccion"]')!
      .value.trim();
    const amountText = row
      .querySelector<HTMLInputElement>('input[name="heredero-monto"]')!
      .value;
    const amount = parseAda(amountText);
    if (!address) {
      errors.push(`Heredero ${index + 1}: falta la dirección.`);
      return;
    }
    if (!addressMatchesNetwork(address, deployment.network)) {
      errors.push(
        `Heredero ${index + 1}: usá una dirección de ${deployment.network} (addr_test1…).`,
      );
      return;
    }
    if (amount === null || amount <= 0n) {
      errors.push(`Heredero ${index + 1}: el monto debe ser mayor que cero.`);
      return;
    }
    try {
      const credential = credentialFromAddress(address);
      if (credential.kind !== "key") {
        errors.push(
          `Heredero ${index + 1}: esta versión solo admite direcciones con llave de pago, no scripts.`,
        );
        return;
      }
      heirs.push({ credential, amount });
    } catch (error) {
      errors.push(`Heredero ${index + 1}: ${errorMessage(error)}`);
    }
  });
  if (errors.length > 0) throw new ValidationError(errors);
  return heirs;
}

function createVault(event: SubmitEvent): void {
  event.preventDefault();
  void runAction("Crear el cofre", async () => {
    if (!contract) throw new Error("Conectá una billetera primero.");
    const errors: string[] = [];

    const deadline = new Date(byId<HTMLInputElement>("fecha-limite").value).getTime();
    if (!Number.isFinite(deadline) || deadline <= Date.now() + 60_000) {
      errors.push("La fecha límite debe estar al menos un minuto en el futuro.");
    }
    const graceDays = parseDays(byId<HTMLInputElement>("dias-gracia").value);
    const releaseDays = parseDays(byId<HTMLInputElement>("dias-liberacion").value);
    const heartbeatDays = parseDays(byId<HTMLInputElement>("dias-latido").value);
    const amount = parseAda(byId<HTMLInputElement>("monto-ada").value);
    if (graceDays === null) errors.push("El período de gracia debe ser un número de días.");
    if (releaseDays === null || releaseDays < 1) {
      errors.push("La liberación debe durar al menos un día.");
    }
    if (heartbeatDays === null || heartbeatDays < 1) {
      errors.push("El máximo entre señales de vida debe ser al menos un día.");
    }
    if (amount === null || amount <= 0n) errors.push("El monto a bloquear debe ser mayor que cero.");
    if (errors.length > 0) throw new ValidationError(errors);

    const heirs = readHeirs();
    const promised = heirs.reduce((total, heir) => total + heir.amount, 0n);
    if (promised > amount!) {
      throw new Error(
        `La suma de los herederos (${formatAda(
          promised,
        )}) supera el monto bloqueado (${formatAda(amount!)}).`,
      );
    }

    const built = await contract.createVault({
      heirs,
      deadline: deadline!,
      grace: graceDays! * DAY_MS,
      release: releaseDays! * DAY_MS,
      maxHeartbeat: heartbeatDays! * DAY_MS,
      lovelace: amount!,
    });
    announce("Firmá la creación del cofre en tu billetera…");
    await built.sign();
    await built.submit();
    announce(`Cofre creado. Transacción ${built.txHash}.`);
    const confirmed = await waitForTx(built.txHash, [deployment.vault.address]);
    announce(
      confirmed
        ? "Cofre confirmado en la cadena."
        : "Cofre enviado. Puede tardar unos minutos en aparecer en la lista.",
    );
  });
}

// ---------------------------------------------------------------------------
// Startup
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  try {
    deployment = parseDeployment(await loadDeployment());
  } catch (error) {
    byId("red").textContent = "Sin desplegar";
    byId("proveedor").textContent = "—";
    byId("pausa").textContent = "—";
    showErrors([
      errorMessage(error),
      "El repositorio incluye instrucciones para desplegar en Preprod y generar este archivo.",
    ]);
    announce("La aplicación no tiene una implementación configurada.");
    return;
  }

  byId("red").textContent =
    deployment.network === "preprod"
      ? "Preprod (red de pruebas de Cardano)"
      : deployment.network;
  byId("proveedor").textContent = providerLabel();
  byId("direccion-cofre").textContent = deployment.vault.address;
  provider = makeProvider(deployment.network);

  const deadline = byId<HTMLInputElement>("fecha-limite");
  deadline.value = dateInputValue(Date.now() + 30 * 24 * 60 * 60 * 1000);
  addHeirRow();
  byId<HTMLButtonElement>("agregar-heredero").addEventListener("click", () => {
    addHeirRow();
    const rows = document.querySelectorAll<HTMLElement>(".heir-row");
    const last = rows[rows.length - 1];
    last?.querySelector<HTMLInputElement>('input[name="heredero-direccion"]')?.focus();
  });
  byId<HTMLFormElement>("form-crear").addEventListener("submit", createVault);
  byId<HTMLButtonElement>("recargar").addEventListener("click", () => {
    announce("Recargando la lista…");
    void refreshAll().then(() => announce("Lista actualizada."));
  });

  await discoverWallets();
  await refreshAll();

  // Re-render the vesting amounts every minute; the chain reads only happen on
  // load, after an action, or when the user presses “Recargar”.
  window.setInterval(() => {
    if (vaults.length > 0) renderVaults();
  }, 60_000);
}

void main();
