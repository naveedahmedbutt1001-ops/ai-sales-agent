import { LoginForm } from "./login-form";

export const metadata = { title: "Sign in · AI Sales Agent" };

export default async function LoginPage({ searchParams }: PageProps<"/login">) {
  const sp = await searchParams;
  const error = typeof sp.error === "string" ? sp.error : null;
  return (
    <div className="grid min-h-screen place-items-center bg-sidebar px-4">
      <div className="w-full max-w-sm rounded-2xl bg-card p-8 shadow-2xl">
        <h1 className="text-xl font-semibold">AI Sales Agent</h1>
        <p className="mt-1 text-sm text-muted-foreground">Private workspace. Sign in with the owner account.</p>
        {error === "not_owner" ? (
          <p className="mt-4 rounded-md bg-destructive/10 px-3 py-2 text-sm text-destructive">This account is not the configured owner.</p>
        ) : null}
        <LoginForm />
      </div>
    </div>
  );
}
