import { describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import type { BookingDto, EventDto } from "@gather/contracts";
import { EventCard } from "./EventCard.js";
import { BookingDialog } from "./BookingDialog.js";
import * as api from "../../lib/api.js";

vi.mock("../../lib/api.js", () => ({
  api: { book: vi.fn() },
  setToken: vi.fn(),
  getToken: vi.fn(() => "tok"),
  onUnauthorized: vi.fn(),
}));

const baseEvent: EventDto = {
  id: "22222222-2222-2222-2222-222222222222",
  code: "JAZZ-1",
  name: "Monsoon Jazz Night",
  venue: "Riverfront Stage",
  category: "CONCERT",
  startsAt: new Date(Date.now() + 86_400_000).toISOString(),
  ticketPrice: "499.00",
  capacity: 100,
  availableSeats: 10,
  description: "Live jazz by the river.",
};

describe("EventCard", () => {
  it("renders price, venue, and seat count; Book calls onBook", async () => {
    const onBook = vi.fn();
    render(
      <MemoryRouter>
        <EventCard event={baseEvent} onBook={onBook} />
      </MemoryRouter>,
    );
    expect(screen.getByText("Monsoon Jazz Night")).toBeInTheDocument();
    expect(screen.getByText(/Riverfront Stage/)).toBeInTheDocument();
    expect(screen.getByText(/₹499\.00/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: /book/i }));
    expect(onBook).toHaveBeenCalledWith(baseEvent);
  });

  it("sold-out events show an explicit disabled state", () => {
    render(
      <MemoryRouter>
        <EventCard event={{ ...baseEvent, availableSeats: 0 }} onBook={() => undefined} />
      </MemoryRouter>,
    );
    expect(screen.getAllByText(/sold out/i).length).toBeGreaterThan(0);
    expect(screen.getByRole("button", { name: /sold out/i })).toBeDisabled();
  });
});

describe("BookingDialog", () => {
  const fakeBooking: BookingDto = {
    id: "33333333-3333-3333-3333-333333333333",
    eventId: baseEvent.id,
    event: {
      id: baseEvent.id,
      name: baseEvent.name,
      venue: baseEvent.venue,
      startsAt: baseEvent.startsAt,
      category: "CONCERT",
    },
    tickets: 2,
    unitPrice: "499.00",
    totalPrice: "998.00",
    bookedAt: new Date().toISOString(),
    status: "CONFIRMED",
    cancelledAt: null,
  };

  it("bounds quantity, computes the total, and confirms with an idempotency key", async () => {
    vi.mocked(api.api.book).mockResolvedValue(fakeBooking);
    const onBooked = vi.fn();
    render(
      <MemoryRouter>
        <BookingDialog
          event={{ ...baseEvent, availableSeats: 3 }}
          open
          onClose={() => undefined}
          onBooked={onBooked}
        />
      </MemoryRouter>,
    );

    const qty = screen.getByLabelText("Tickets");
    expect(qty).toHaveValue(1);
    await userEvent.click(screen.getByRole("button", { name: /more tickets|increase/i }));
    await userEvent.click(screen.getByRole("button", { name: /more tickets|increase/i }));
    await userEvent.click(screen.getByRole("button", { name: /more tickets|increase/i }));
    expect(qty).toHaveValue(3);
    expect(screen.getByText(/₹1,497\.00/)).toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: /confirm/i }));
    await vi.waitFor(() => expect(vi.mocked(api.api.book)).toHaveBeenCalled());
    const [eventId, tickets, key] = vi.mocked(api.api.book).mock.calls[0]!;
    expect(eventId).toBe(baseEvent.id);
    expect(tickets).toBe(3);
    expect(key).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
    expect(await screen.findByText(/₹998\.00/)).toBeInTheDocument();
    expect(onBooked).toHaveBeenCalled();
  });
});
