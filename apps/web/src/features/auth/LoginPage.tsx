import { useState } from "react";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { Link, useLocation, useNavigate } from "react-router-dom";
import { Eye, EyeOff } from "lucide-react";
import { loginSchema, type LoginInput } from "@gather/contracts";
import { api, ApiError } from "../../lib/api.js";
import { useAuthOptional } from "./auth-context.js";
import { Button, Field, Input } from "../../components/ui/ui.js";
import { CategoryArt } from "../../components/ui/CategoryArt.js";

export function LoginPage() {
  return (
    <AuthShell
      title="Welcome back"
      intro="Sign in to book events and manage your tickets."
      footer={
        <p className="text-sm text-muted">
          New to Gather?{" "}
          <Link to="/register" className="font-semibold text-pine underline">
            Create an account
          </Link>
        </p>
      }
    >
      <LoginForm />
    </AuthShell>
  );
}

function LoginForm() {
  const auth = useAuthOptional();
  const navigate = useNavigate();
  const location = useLocation();
  const [showPassword, setShowPassword] = useState(false);
  const [serverError, setServerError] = useState<string | null>(null);
  const {
    register,
    handleSubmit,
    formState: { errors, isSubmitting },
  } = useForm<LoginInput>({ resolver: zodResolver(loginSchema), mode: "onSubmit" });

  const from = (location.state as { from?: string } | null)?.from;
  const destination = from && from.startsWith("/") && !from.startsWith("//") ? from : "/events";

  const onSubmit = async (input: LoginInput) => {
    setServerError(null);
    try {
      const result = await api.login(input);
      auth?.signIn(result);
      navigate(destination, { replace: true });
    } catch (err) {
      setServerError(err instanceof ApiError ? err.message : "Could not sign in. Please try again.");
    }
  };

  return (
    <form onSubmit={handleSubmit(onSubmit)} noValidate className="space-y-4">
      {serverError ? (
        <p
          role="alert"
          className="rounded-lg border border-danger/40 bg-danger/5 px-3 py-2 text-sm font-medium text-danger"
        >
          {serverError}
        </p>
      ) : null}
      <Field label="Email" htmlFor="login-email" error={errors.email?.message}>
        {(control) => (
          <Input
            {...control}
            type="email"
            autoComplete="email"
            placeholder="you@example.com"
            {...register("email")}
          />
        )}
      </Field>
      <Field label="Password" htmlFor="login-password" error={errors.password?.message}>
        {(control) => (
          <div className="relative">
            <Input
              {...control}
              type={showPassword ? "text" : "password"}
              autoComplete="current-password"
              {...register("password")}
            />
            <button
              type="button"
              aria-label={showPassword ? "Hide password" : "Show password"}
              aria-pressed={showPassword}
              onClick={() => setShowPassword((v) => !v)}
              className="absolute right-1 top-1/2 min-h-11 min-w-11 -translate-y-1/2 rounded-lg p-2 text-muted hover:text-ink"
            >
              {showPassword ? (
                <EyeOff className="h-5 w-5" aria-hidden />
              ) : (
                <Eye className="h-5 w-5" aria-hidden />
              )}
            </button>
          </div>
        )}
      </Field>
      <Button type="submit" className="w-full" disabled={isSubmitting}>
        {isSubmitting ? "Signing in…" : "Sign in"}
      </Button>
    </form>
  );
}

export function AuthShell({
  title,
  intro,
  children,
  footer,
}: {
  title: string;
  intro: string;
  children: React.ReactNode;
  footer?: React.ReactNode;
}) {
  return (
    <main className="mx-auto grid max-w-[1200px] gap-8 px-4 py-10 sm:px-6 lg:grid-cols-2 lg:items-center">
      <div className="order-2 lg:order-1">
        <h1 className="font-serif text-3xl leading-tight text-ink sm:text-4xl">{title}</h1>
        <p className="mt-3 max-w-md text-base text-muted">{intro}</p>
        <div className="mt-6 max-w-md">
          {children}
          {footer ? <div className="mt-5">{footer}</div> : null}
        </div>
      </div>
      <div className="order-1 grid grid-cols-2 gap-3 lg:order-2" aria-hidden>
        <div className="overflow-hidden rounded-xl border border-line">
          <CategoryArt category="CONCERT" className="h-full w-full" />
        </div>
        <div className="overflow-hidden rounded-xl border border-line">
          <CategoryArt category="THEATRE" className="h-full w-full" />
        </div>
        <div className="overflow-hidden rounded-xl border border-line">
          <CategoryArt category="SPORTS" className="h-full w-full" />
        </div>
        <div className="overflow-hidden rounded-xl border border-line">
          <CategoryArt category="CONFERENCE" className="h-full w-full" />
        </div>
      </div>
    </main>
  );
}
