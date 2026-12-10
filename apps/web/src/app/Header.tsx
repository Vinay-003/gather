import type { UserDto } from "@gather/contracts";

export function Header(_props: { user: UserDto | null; onSignOut: () => void }) {
  return <header>Gather</header>;
}
