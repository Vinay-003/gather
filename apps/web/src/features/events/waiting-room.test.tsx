import { expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { WaitingRoomPage } from "./WaitingRoomPage.js";

vi.mock("../../lib/api.js", () => ({
  api: {
    getEvent: vi.fn(async () => ({
      id: "e",
      name: "Jazz Night",
      venue: "Hall",
      category: "CONCERT",
      startsAt: "2030-01-01T12:00:00Z",
    })),
    waitingStatus: vi.fn(async () => ({
      eventId: "e",
      saleGeneration: "g",
      entryId: "i",
      requestedQuantity: 2,
      status: "WAITING",
      position: 7,
      bookingRequestId: null,
      bookingId: null,
      failureCode: null,
      pollAfterMs: 30000,
    })),
  },
}));

it("recovers the waiting entry without joining and shows its position", async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={["/events/e/waiting-room"]}>
        <Routes>
          <Route path="/events/:id/waiting-room" element={<WaitingRoomPage />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
  expect(await screen.findByText("Jazz Night")).toBeInTheDocument();
  expect(await screen.findByText(/position 7/i)).toBeInTheDocument();
  expect(screen.getByText(/does not guarantee/i)).toBeInTheDocument();
});
