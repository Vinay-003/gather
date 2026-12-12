import { Link, NavLink } from "react-router-dom";
import { LogOut, Ticket } from "lucide-react";
import type { UserDto } from "@gather/contracts";

const linkClass = ({ isActive }: { isActive: boolean }) =>
  `inline-flex min-h-11 items-center rounded-lg px-3 text-sm font-semibold ${isActive ? "bg-accent text-accent-ink" : "text-ink hover:bg-line/60"}`;

export function Header({ user, onSignOut }: { user: UserDto | null; onSignOut: () => void }) {
  return (
    <header className="border-b border-line bg-surface">
      <div className="page-shell grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-2 gap-y-1 py-2 md:grid-cols-[auto_minmax(0,1fr)_auto]">
        <Link
          to="/events"
          className="inline-flex min-h-11 items-center gap-2 justify-self-start text-xl font-extrabold tracking-tight text-pine md:mr-2"
        >
          <Ticket className="h-6 w-6" aria-hidden />
          Gather
        </Link>
        <nav
          aria-label="Primary"
          className="col-span-full row-start-2 flex flex-wrap items-center gap-1 md:col-span-1 md:col-start-2 md:row-start-1"
        >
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
        <div className="col-start-2 row-start-1 flex items-center gap-2 md:col-start-3">
          {user ? (
            <>
              <span
                className="hidden max-w-40 truncate text-sm text-muted md:block"
                aria-label={`Signed in as ${user.displayName}`}
              >
                {user.displayName}
              </span>
              <button
                type="button"
                onClick={onSignOut}
                className="inline-flex min-h-11 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg px-3 text-sm font-semibold text-ink hover:bg-line/60"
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
