import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { useQueryClient } from "@tanstack/react-query";
import type { AuthResponse, UserDto } from "@gather/contracts";
import { onUnauthorized, setToken } from "../../lib/api.js";

export interface BookingRecovery {
  key: string;
  tickets: number;
  message: string;
}

interface AuthState {
  user: UserDto | null;
  signIn: (result: AuthResponse) => void;
  signOut: () => void;
  bookingRecovery?: Map<string, BookingRecovery>;
}

export const AuthContext = createContext<AuthState | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<UserDto | null>(null);
  const queryClient = useQueryClient();

  const signOut = useCallback(() => {
    setToken(null);
    setUser(null);
    queryClient.clear();
  }, [queryClient]);

  const signIn = useCallback((result: AuthResponse) => {
    setToken(result.accessToken);
    setUser(result.user);
  }, []);

  useEffect(() => {
    onUnauthorized(() => {
      setUser(null);
      queryClient.clear();
    });
  }, [queryClient]);

  // Token is memory-only: a page refresh intentionally signs out, and the
  // user simply signs in again (30-minute tokens, no refresh endpoint).
  const bookingRecovery = useMemo(() => new Map<string, BookingRecovery>(), [user?.id]);
  const value = useMemo<AuthState>(
    () => ({ user, signIn, signOut, bookingRecovery }),
    [user, signIn, signOut, bookingRecovery],
  );
  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthState {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error("useAuth must be used inside AuthProvider");
  return ctx;
}

export function useAuthOptional(): AuthState | null {
  return useContext(AuthContext);
}
