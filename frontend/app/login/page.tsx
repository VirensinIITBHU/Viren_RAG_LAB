import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { LoginForm } from "@/components/login-form";
import { LoginScene } from "@/components/scene/login-scene";
import { runtimeConfig } from "@/lib/server-config";

export const metadata: Metadata = { title: "Log in" };

export default function LoginPage() {
  if (runtimeConfig().authDisabled) redirect("/");
  return (
    <div className="login">
      <LoginScene />
      <main className="login-main">
        <LoginForm />
        <p className="login-about">Answers from your PDFs, with the evidence attached.</p>
      </main>
    </div>
  );
}
