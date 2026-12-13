import { afterEach, expect, it, vi } from "vitest";
import { act, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { EventDetailPage } from "./EventDetailPage.js";

const mocked = vi.hoisted(() => ({ getEvent: vi.fn(), getSale: vi.fn() }));
vi.mock("../../lib/api.js", () => ({ api: mocked, ApiError: class extends Error {} }));
vi.mock("./BookingDialog.js", () => ({ BookingDialog: () => null }));

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  document.querySelector("[data-gather-turnstile]")?.remove();
});

it("renders security verification when the sale loads before the event", async () => {
  vi.stubEnv("VITE_HIGH_DEMAND_BOOKING_ENABLED", "true");
  vi.stubEnv("VITE_TURNSTILE_SITE_KEY", "public-test-key");
  let resolveEvent!: (event: unknown) => void;
  mocked.getEvent.mockReturnValue(
    new Promise((resolve) => {
      resolveEvent = resolve;
    }),
  );
  mocked.getSale.mockResolvedValue({ bookingMode: "QUEUED", maxTicketsPerUser: 2 });
  const turnstile = { render: vi.fn(() => "widget"), remove: vi.fn(), reset: vi.fn() };
  vi.stubGlobal("turnstile", turnstile);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={["/events/e"]}>
        <Routes>
          <Route path="/events/:id" element={<EventDetailPage />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
  await waitFor(() => expect(mocked.getSale).toHaveBeenCalled());
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
  await act(async () =>
    resolveEvent({
      id: "e",
      name: "Test event",
      venue: "Hall",
      category: "OTHER",
      startsAt: "2030-01-01T12:00:00Z",
      ticketPrice: "1",
      availableSeats: 5,
      capacity: 5,
    }),
  );
  expect(await screen.findByText("Test event")).toBeInTheDocument();
  await waitFor(() => expect(turnstile.render).toHaveBeenCalledOnce());
});
