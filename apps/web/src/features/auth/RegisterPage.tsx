import { useState } from "react";
import { useForm } from "react-hook-form";
import { zodResolver } from "@hookform/resolvers/zod";
import { Link, useNavigate } from "react-router-dom";
import { Eye, EyeOff } from "lucide-react";
import { registerSchema, type RegisterInput } from "@gather/contracts";
import { api, ApiError } from "../../lib/api.js";
import { useAuthOptional } from "./auth-context.js";
import { AuthShell } from "./LoginPage.js";
import { Button, Field, Input } from "../../components/ui/ui.js";

export function RegisterPage() {
  const auth = useAuthOptional();
  const navigate = useNavigate();
  const [showPassword, setShowPassword] = useState(false);
  const [serverError, setServerError] = useState<string | null>(null);
  const {
    register,
    handleSubmit,
    formState: { errors, isSubmitting },
  } = useForm<RegisterInput>({ resolver: zodResolver(registerSchema), mode: "onSubmit" });

  const onSubmit = async (input: RegisterInput) => {
    setServerError(null);
    try {
      const result = await api.register(input);
      auth?.signIn(result);
      navigate("/events", { replace: true });
    } catch (err) {
      setServerError(
        err instanceof ApiError ? err.message : "Could not create your account. Please try again.",
      );
    }
  };

  return (
    <AuthShell
      title="Create your account"
      intro="Book concerts, conferences, matches and plays across India. No payment is taken here — Gather confirms your reservation instantly."
      footer={
        <p className="text-sm text-muted">
          Already have an account?{" "}
          <Link to="/login" className="font-semibold text-pine underline">
            Sign in
          </Link>
        </p>
      }
    >
      <form onSubmit={handleSubmit(onSubmit)} noValidate className="space-y-4">
        {serverError ? (
          <p
            role="alert"
            className="rounded-lg border border-danger/40 bg-danger/5 px-3 py-2 text-sm font-medium text-danger"
          >
            {serverError}
          </p>
        ) : null}
        <Field label="Display name" htmlFor="reg-name" error={errors.displayName?.message}>
          {(control) => (
            <Input {...control} autoComplete="name" placeholder="Asha Rao" {...register("displayName")} />
          )}
        </Field>
        <Field label="Email" htmlFor="reg-email" error={errors.email?.message}>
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
        <Field label="Password" htmlFor="reg-password" error={errors.password?.message}>
          {(control) => (
            <div className="relative">
              <Input
                {...control}
                type={showPassword ? "text" : "password"}
                autoComplete="new-password"
                placeholder="At least 12 characters"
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
          {isSubmitting ? "Creating account…" : "Create account"}
        </Button>
      </form>
    </AuthShell>
  );
}
