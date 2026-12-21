export const metadata = { title: "Unsubscribed" };

export default async function Unsubscribed({ searchParams }: PageProps<"/unsubscribed">) {
  const ok = (await searchParams).ok === "1";
  return (
    <div className="grid min-h-screen place-items-center px-4">
      <div className="max-w-md rounded-xl border bg-card p-8 text-center shadow-sm">
        <h1 className="text-lg font-semibold">{ok ? "You have been unsubscribed" : "This link is not valid"}</h1>
        <p className="mt-2 text-sm text-muted-foreground">
          {ok ? "You will not receive further emails from this sender. Sorry for the interruption." : "The unsubscribe link may be incomplete. Reply to the email with \"unsubscribe\" and you will be removed."}
        </p>
      </div>
    </div>
  );
}
