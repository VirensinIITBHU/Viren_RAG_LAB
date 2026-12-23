"use client";

import { useEffect } from "react";

export default function ErrorPage({ error, reset }: { error: Error; reset: () => void }) {
  useEffect(() => console.error(error), [error]);
  return (
    <main className="message-page">
      <h1>This page stopped working</h1>
      <p>Your collections and chats are saved. Try loading it again.</p>
      <button className="button button-primary" onClick={reset}>Try again</button>
    </main>
  );
}
