"use client";

import { useState } from "react";

const USERS = ["maya@marlowhome.example", "theo@marlowhome.example"];

/** A small chat page that picks the signed-in user, so the demo needs no headers. */
export default function Page() {
  const [user, setUser] = useState(USERS[0] as string);
  const [message, setMessage] = useState("What did we spend on paid search?");
  const [lines, setLines] = useState<{ who: string; text: string }[]>([]);
  const [busy, setBusy] = useState(false);

  async function send(event: React.FormEvent) {
    event.preventDefault();
    if (!message.trim() || busy) return;
    setBusy(true);
    setLines((all) => [...all, { who: "You", text: message }]);
    const response = await fetch("/api/chat", {
      method: "POST",
      headers: { "content-type": "application/json", "x-demo-user": user },
      body: JSON.stringify({ message, thread_id: `thread-${user}` }),
    });
    const body = (await response.json()) as { answer?: string; detail?: string };
    setLines((all) => [...all, { who: "Assistant", text: body.answer ?? body.detail ?? "No answer" }]);
    setMessage("");
    setBusy(false);
  }

  return (
    <main>
      <h1>Spend assistant</h1>
      <label>
        Signed in as{" "}
        <select value={user} onChange={(event) => setUser(event.target.value)}>
          {USERS.map((email) => (
            <option key={email}>{email}</option>
          ))}
        </select>
      </label>
      <ul style={{ listStyle: "none", padding: 0 }}>
        {lines.map((line, index) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: the list only grows
          <li key={index} style={{ margin: "12px 0" }}>
            <strong>{line.who}:</strong> {line.text}
          </li>
        ))}
      </ul>
      <form onSubmit={send} style={{ display: "flex", gap: 8 }}>
        <input value={message} onChange={(event) => setMessage(event.target.value)} style={{ flex: 1, padding: 8 }} />
        <button type="submit" disabled={busy}>
          Ask
        </button>
      </form>
    </main>
  );
}
