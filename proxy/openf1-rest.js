export const API_BASE = "https://api.openf1.org/v1";

export const REQUEST_DELAY_MS = 1800;

export function requestDelayMs() {
  return REQUEST_DELAY_MS;
}

export function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

// 404 means an empty window, not an error. Callers that must tell "no data" from "failed" pass errorValue=null.
export async function fetchJSON(
  url,
  retries = 4,
  tag = "[openf1-rest]",
  errorValue = [],
) {
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const response = await fetch(url);
      if (response.status === 429 || response.status >= 500) {
        const delay = 2000 * (attempt + 1);
        console.warn(
          `${tag} HTTP ${response.status}, retrying in ${delay / 1000}s...`,
        );
        await sleep(delay);
        continue;
      }
      if (response.status === 404) {
        return [];
      }
      if (!response.ok) {
        console.error(`${tag} API error: ${response.status} for ${url}`);
        return errorValue;
      }
      return await response.json();
    } catch (error) {
      const isLastAttempt = attempt >= retries;
      if (isLastAttempt) break;
      const delay = 2000 * (attempt + 1);
      console.warn(
        `${tag} Transient error (attempt ${attempt + 1}/${retries + 1}), retrying in ${delay / 1000}s: ${error.message}`,
      );
      await sleep(delay);
    }
  }
  console.error(`${tag} Giving up after ${retries + 1} attempts for ${url}`);
  return errorValue;
}
