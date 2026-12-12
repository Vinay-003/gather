import { describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, Routes, Route } from "react-router-dom";
import { LoginPage } from "./LoginPage.js";
import { RegisterPage } from "./RegisterPage.js";
import { Header } from "../../app/Header.js";
import { ProtectedRoute } from "../../app/ProtectedRoute.js";
import * as api from "../../lib/api.js";

vi.mock("../../lib/api.js", () => ({
  api: {
    register: vi.fn(),
    login: vi.fn(),
    me: vi.fn(),
    listEvents: vi.fn(),
    searchEvents: vi.fn(),
    getEvent: vi.fn(),
    book: vi.fn(),
    myBookings: vi.fn(),
    cancelBooking: vi.fn(),
    createEvent: vi.fn(),
    updateEvent: vi.fn(),
    deleteEvent: vi.fn(),
    addSeats: vi.fn(),
    adminEvents: vi.fn(),
  },
  setToken: vi.fn(),
  getToken: vi.fn(() => null),
  onUnauthorized: vi.fn(),
}));

const customer = {
  id: "11111111-1111-1111-1111-111111111111",
  email: "a@example.com",
  displayName: "Asha",
  role: "CUSTOMER" as const,
};
const admin = { ...customer, role: "ADMIN" as const };

describe("login form", () => {
  it("associates validation errors with the invalid login fields", async () => {
    render(
      <MemoryRouter>
        <LoginPage />
      </MemoryRouter>,
    );
    const email = screen.getByLabelText("Email");
    expect(email).not.toHaveAttribute("aria-invalid");
    await userEvent.click(screen.getByRole("button", { name: /sign in/i }));
    const error = await screen.findByText(/valid email/i);
    expect(email).toHaveAttribute("aria-invalid", "true");
    expect(email).toHaveAccessibleDescription(error.textContent ?? "");
  });

  it("submits credentials and calls the API", async () => {
    vi.mocked(api.api.login).mockResolvedValue({
      accessToken: "tok",
      expiresIn: 1800,
      user: customer,
    });
    render(
      <MemoryRouter>
        <LoginPage />
      </MemoryRouter>,
    );
    await userEvent.type(screen.getByLabelText("Email"), "a@example.com");
    await userEvent.type(screen.getByLabelText("Password"), "password-12345");
    await userEvent.click(screen.getByRole("button", { name: /sign in/i }));
    expect(await vi.waitFor(() => vi.mocked(api.api.login).mock.calls.length)).toBeGreaterThan(0);
    expect(vi.mocked(api.api.login).mock.calls[0]?.[0]).toMatchObject({ email: "a@example.com" });
  });
});

describe("register form", () => {
  it("rejects passwords shorter than 12 characters inline", async () => {
    render(
      <MemoryRouter>
        <RegisterPage />
      </MemoryRouter>,
    );
    await userEvent.type(screen.getByLabelText("Display name"), "Asha Rao");
    await userEvent.type(screen.getByLabelText("Email"), "a@example.com");
    await userEvent.type(screen.getByLabelText("Password"), "short");
    await userEvent.click(screen.getByRole("button", { name: /create/i }));
    const error = await screen.findByText(/12/i);
    const password = screen.getByLabelText("Password");
    expect(password).toHaveAttribute("aria-invalid", "true");
    expect(password).toHaveAccessibleDescription(error.textContent ?? "");
    expect(screen.getByLabelText("Email")).not.toHaveAttribute("aria-invalid");
    expect(vi.mocked(api.api.register)).not.toHaveBeenCalled();
  });
});

describe("header and route guards", () => {
  it("shows the admin link only to admins", () => {
    const wrap = (user: typeof customer | typeof admin) => (
      <MemoryRouter>
        <Header user={user} onSignOut={() => undefined} />
      </MemoryRouter>
    );
    const { rerender } = render(wrap(customer));
    expect(screen.queryByRole("link", { name: /admin/i })).not.toBeInTheDocument();
    rerender(wrap(admin));
    expect(screen.getByRole("link", { name: /admin/i })).toBeInTheDocument();
  });

  it("protected route redirects signed-out users to login", () => {
    render(
      <MemoryRouter initialEntries={["/events"]}>
        <Routes>
          <Route path="/login" element={<div>Login page</div>} />
          <Route
            path="/events"
            element={
              <ProtectedRoute>
                <div>Secret events</div>
              </ProtectedRoute>
            }
          />
        </Routes>
      </MemoryRouter>,
    );
    expect(screen.getByText("Login page")).toBeInTheDocument();
  });
});
