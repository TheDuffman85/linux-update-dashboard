import type { ReactNode } from "react";
import { useBranding } from "../lib/branding";
import { AppLogo } from "./AppLogo";
import { AppVersion } from "./AppVersion";

export function AuthLayout({ title, description, children }: {
  title: string;
  description: string;
  children: ReactNode;
}) {
  const { appName } = useBranding();
  return (
    <main className="min-h-dvh grid place-items-center p-4">
      <div className="w-full max-w-[26rem] min-w-0">
        <div className="flex items-center gap-2.5 mb-6">
          <AppLogo size={36} />
          <span className="text-lg font-semibold tracking-tight break-words min-w-0">{appName}</span>
        </div>
        <div className="bg-surface rounded-xl border border-border p-6 sm:p-8">
          <h1 className="text-2xl tracking-tight font-semibold">{title}</h1>
          <p className="mt-1 mb-6 text-sm text-slate-600 dark:text-slate-300 break-words">{description}</p>
          {children}
        </div>
        {__APP_VERSION__ ? (
          <div className="mt-4 text-center text-[11px] text-slate-400">
            <AppVersion />
          </div>
        ) : null}
      </div>
    </main>
  );
}
