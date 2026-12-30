// What a page asks of the home page's server.

/** Send a change and read the answer; a refusal is thrown with the reason to show. */
export async function send<T>(path: string, body: Record<string, unknown>): Promise<T> {
  const response = await fetch(path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const answer = (await response.json().catch(() => null)) as (T & { error?: string }) | null;
  if (!response.ok || !answer) throw new Error(answer?.error ?? "ACM did not answer. Is it still running?");
  return answer;
}

/** The file a new document gets from the name someone typed. */
export function newDocumentPath(folder: string, name: string): string {
  return `${folder}/${name.trim().replaceAll("/", "-").replace(/\.md$/i, "")}.md`;
}

/** A document's address, saying which of its projects to show beside it. */
export const inProject = (url: string, project?: string) =>
  project ? `${url}?${new URLSearchParams({ project })}` : url;
