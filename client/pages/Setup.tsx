import { useState } from "react";
import { AuthLayout } from "../components/AuthLayout";
import { useAuth } from "../context/AuthContext";
import { validatePassword } from "../lib/form-validation";
import { useI18n } from "../lib/i18n";

export default function Setup() {
  const { setup } = useAuth();
  const { t } = useI18n();
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError("");
    const passwordError = validatePassword(password);
    if (passwordError) {
      setError(passwordError);
      return;
    }
    setLoading(true);
    try {
      await setup(username, password);
    } catch (err: unknown) {
      setError((err as Error).message || t("pages.setup.setupFailed"));
    } finally {
      setLoading(false);
    }
  };

  return (
    <AuthLayout
      title={t("pages.setup.initialSetup")}
      description={t("pages.setup.createYourAdminAccount")}
    >
      {error && (
        <div className="mb-4 p-3 rounded-lg bg-red-50 dark:bg-red-900/20 text-red-600 dark:text-red-400 text-sm">
          {error}
        </div>
      )}

      <form onSubmit={handleSubmit} className="space-y-4">
        <div>
          <label htmlFor="setup-username" className="block text-sm font-medium mb-1.5">
            {t("pages.setup.username")}
          </label>
          <input
            type="text"
            id="setup-username"
            value={username}
            onChange={(e) => setUsername(e.target.value)}
            required
            className="w-full px-3 py-2 rounded-lg border border-border bg-white dark:bg-slate-900 focus:outline-none focus:ring-2 focus:ring-blue-500 text-sm"
          />
        </div>
        <div>
          <label htmlFor="setup-password" className="block text-sm font-medium mb-1.5">
            {t("pages.setup.password")}
          </label>
          <input
            type="password"
            id="setup-password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            required
            minLength={8}
            className="w-full px-3 py-2 rounded-lg border border-border bg-white dark:bg-slate-900 focus:outline-none focus:ring-2 focus:ring-blue-500 text-sm"
          />
          <p className="mt-1 text-xs text-slate-400">
            {t("pages.setup.minimumCharactersWithUppercaseLowercaseAndADigit")}
          </p>
        </div>
        <button
          type="submit"
          disabled={loading}
          className="w-full py-2 bg-blue-600 hover:bg-blue-700 text-white rounded-lg text-sm font-medium transition-colors disabled:opacity-50"
        >
          {loading ? <span className="spinner spinner-sm" /> : t("pages.setup.createAccount")}
        </button>
      </form>
    </AuthLayout>
  );
}
