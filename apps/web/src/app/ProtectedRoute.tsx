import type { ReactNode } from "react";
import { Navigate, useLocation } from "react-router-dom";
import { useAuthOptional } from "../features/auth/auth-context.js";

export function ProtectedRoute({
  children,
  adminOnly = false,
}: {
  children: ReactNode;
  adminOnly?: boolean;
}) {
  const auth = useAuthOptional();
  const location = useLocation();
  const user = auth?.user ?? null;

  if (!user) {
    // Preserve the intended destination (internal paths only).
    const from =
      location.pathname.startsWith("/") && !location.pathname.startsWith("//")
        ? location.pathname + location.search
        : "/events";
    return <Navigate to="/login" replace state={{ from }} />;
  }
  if (adminOnly && user.role !== "ADMIN") {
    return <Navigate to="/events" replace />;
  }
  return <>{children}</>;
}
