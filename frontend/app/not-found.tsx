import Link from "next/link";

export default function NotFound() {
  return (
    <main className="message-page">
      <h1>Page not found</h1>
      <p>The link may be old or mistyped.</p>
      <Link className="button button-primary" href="/">Go to your collections</Link>
    </main>
  );
}
