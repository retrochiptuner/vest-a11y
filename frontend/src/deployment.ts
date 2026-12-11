// Public deployment description written by
// `just -f off-chain/Justfile export-frontend` (or `npx tsx src/cli.ts
// export-frontend`). It contains only public chain data: the Settings reference
// and the derived vault address. The frontend fetches it at runtime, so a fresh
// clone can point at a different deployment by replacing this file.
//
// Until a preprod deployment is generated, the file is absent. Vite then serves
// index.html for the missing path, so detect that instead of failing on JSON.

export async function loadDeployment(): Promise<unknown> {
  const response = await fetch(`${import.meta.env.BASE_URL}deployment.json`, {
    cache: "no-store",
  });
  if (!response.ok) {
    throw new Error(
      `No se encontró deployment.json (HTTP ${response.status}). ` +
        "Generálo con: just -f off-chain/Justfile export-frontend",
    );
  }
  const text = await response.text();
  if (text.trimStart().startsWith("<")) {
    throw new Error(
      "No hay una implementación configurada: falta frontend/public/deployment.json. " +
        "Generálo con: just -f off-chain/Justfile export-frontend",
    );
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new Error("deployment.json no es JSON válido.");
  }
}
