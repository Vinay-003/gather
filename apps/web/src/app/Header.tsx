import { Link, NavLink } from "react-router-dom";
import { LogOut, Ticket } from "lucide-react";
import type { UserDto } from "@gather/contracts";

const linkClass = ({ isActive }: { isActive: boolean }) =>
  `inline-flex min-h-11 items-center rounded-lg px-3 text-sm font-semibold ${isActive ? "bg-accent text-accent-ink" : "text-ink hover:bg-line/60"}`;

export function Header({ user, onSignOut }: { user: UserDto | null; onSignOut: () => void }) {
  return (
    <header className="border-b border-line bg-surface">
      <div className="mx-auto flex max-w-[1200px] flex-wrap items-center gap-x-2 gap-y-1 px-4 py-2 sm:px-6">
        <Link
          to="/events"
          className="mr-2 inline-flex min-h-11 items-center gap-2 text-xl font-extrabold tracking-tight text-pine"
        >
          <Ticket className="h-6 w-6" aria-hidden />
          Gather
        </Link>
        <nav aria-label="Primary" className="flex flex-wrap items-center gap-1">
          <NavLink to="/events" className={linkClass}>
            Discover
          </NavLink>
          <NavLink to="/bookings" className={linkClass}>
            My bookings
          </NavLink>
          {user?.role === "ADMIN" ? (
            <NavLink to="/admin/events" className={linkClass}>
              Admin
            </NavLink>
          ) : null}
        </nav>
        <div className="ml-auto flex items-center gap-2">
          {user ? (
            <>
              <span
                className="hidden text-sm text-muted sm:inline"
                aria-label={`Signed in as ${user.displayName}`}
              >
                {user.displayName}
              </span>
              <button
                type="button"
                onClick={onSignOut}
                className="inline-flex min-h-11 items-center gap-1.5 rounded-lg px-3 text-sm font-semibold text-ink hover:bg-line/60"
              >
                <LogOut className="h-4 w-4" aria-hidden />
                Sign out
              </button>
            </>
          ) : (
            <NavLink to="/login" className={linkClass}>
              Sign in
            </NavLink>
          )}
        </div>
      </div>
    </header>
  );
}
