import type {
  AuthResponse,
  BookingDto,
  CreateEventInput,
  EventDto,
  LoginInput,
  Paginated,
  RegisterInput,
  UpdateEventInput,
  UserDto,
  SaleConfig,
  AdminSaleUpsert,
  QueueMetrics,
  WaitingRoomStatus,
  WaitingRoomJoin,
} from "@gather/contracts";

const BASE = (import.meta.env.VITE_API_BASE_URL as string | undefined) ?? "http://localhost:4000";

// Access token lives in memory only (a refresh signs the user out, by design).
let token: string | null = null;
let unauthorizedHandler: (() => void) | null = null;

export function setToken(next: string | null): void {
  token = next;
}
export function getToken(): string | null {
  return token;
}
export function onUnauthorized(handler: () => void): void {
  unauthorizedHandler = handler;
}

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details?: unknown;
  constructor(status: number, code: string, message: string, details?: unknown) {
    super(message);
    this.status = status;
    this.code = code;
    if (details !== undefined) this.details = details;
  }
  get isNetworkError(): boolean {
    return this.code === "NETWORK_ERROR";
  }
}

/** Friendly copy for known API codes (components may add context). */
export function messageForCode(code: string): string | null {
  switch (code) {
    case "EMAIL_EXISTS":
      return "An account with this email already exists. Try signing in instead.";
    case "INVALID_CREDENTIALS":
      return "Email or password is incorrect.";
    case "EVENT_CODE_EXISTS":
      return "An event with this code already exists.";
    case "INSUFFICIENT_SEATS":
      return "There are not enough seats left for that many tickets.";
    case "EVENT_ALREADY_STARTED":
      return "This event has already started.";
    case "ALREADY_CANCELLED":
      return "This booking has already been cancelled.";
    case "IDEMPOTENCY_CONFLICT":
      return "This booking request was already used for a different booking.";
    case "EVENT_HAS_BOOKINGS":
      return "This event has confirmed bookings and cannot be deleted.";
    case "SCHEDULE_CHANGE_RESTRICTED":
      return "The schedule cannot change while confirmed bookings exist.";
    case "DB_UNAVAILABLE":
      return "Gather is busy right now. Please retry in a moment.";
    case "RATE_LIMITED":
      return "Too many attempts. Please wait a moment and try again.";
    default:
      return null;
  }
}

async function request<T>(path: string, init: RequestInit & { skipUnauthorized?: boolean } = {}): Promise<T> {
  const { skipUnauthorized, headers, ...rest } = init;
  const finalHeaders = new Headers(headers);
  if (init.body !== undefined && !finalHeaders.has("content-type")) {
    finalHeaders.set("content-type", "application/json");
  }
  if (token) finalHeaders.set("authorization", `Bearer ${token}`);

  let res: Response;
  try {
    res = await fetch(`${BASE}${path}`, { ...rest, headers: finalHeaders });
  } catch {
    throw new ApiError(0, "NETWORK_ERROR", "Could not reach Gather. Check your connection and retry.");
  }

  if (res.status === 204) return undefined as T;

  let body: unknown = null;
  try {
    body = await res.json();
  } catch {
    /* empty or non-JSON body */
  }

  if (!res.ok) {
    const envelope = (body as { error?: { code?: string; message?: string; details?: unknown } } | null)
      ?.error;
    const code = envelope?.code ?? "INTERNAL_ERROR";
    const message = envelope?.message ?? "Unexpected server error";
    if (res.status === 401 && !skipUnauthorized) {
      token = null;
      unauthorizedHandler?.();
    }
    throw new ApiError(res.status, code, messageForCode(code) ?? message, envelope?.details);
  }
  if (body === null) {
    throw new ApiError(0, "NETWORK_ERROR", "Gather did not return a complete response. Please retry.");
  }
  return body as T;
}

function qs(params: object): string {
  const search = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== "") search.set(k, String(v));
  }
  const s = search.toString();
  return s ? `?${s}` : "";
}

export interface SearchParams {
  page?: number;
  pageSize?: number;
  name?: string;
  venue?: string;
  category?: string;
  from?: string;
  to?: string;
  minPrice?: string;
  maxPrice?: string;
  q?: string;
}

export const api = {
  register: (input: RegisterInput) =>
    request<AuthResponse>("/api/auth/register", {
      method: "POST",
      body: JSON.stringify(input),
      skipUnauthorized: true,
    }),
  login: (input: LoginInput) =>
    request<AuthResponse>("/api/auth/login", {
      method: "POST",
      body: JSON.stringify(input),
      skipUnauthorized: true,
    }),
  me: () => request<UserDto>("/api/auth/me"),

  listEvents: (page = 1, pageSize = 12) =>
    request<Paginated<EventDto>>(`/api/events${qs({ page, pageSize })}`),
  searchEvents: (params: SearchParams) => request<Paginated<EventDto>>(`/api/events/search${qs(params)}`),
  getEvent: (id: string) => request<EventDto>(`/api/events/${id}`),
  getSale: (id: string) => request<SaleConfig>(`/api/events/${id}/sale`),
  getAdminSale: (id: string) => request<SaleConfig>(`/api/admin/events/${id}/sale`),
  updateAdminSale: (id: string, input: AdminSaleUpsert) =>
    request<SaleConfig>(`/api/admin/events/${id}/sale`, { method: "PUT", body: JSON.stringify(input) }),
  openSale: (id: string, saleGeneration: string) =>
    request<SaleConfig>(`/api/admin/events/${id}/sale/open`, {
      method: "POST",
      body: JSON.stringify({ saleGeneration }),
    }),
  closeSale: (id: string, saleGeneration: string) =>
    request<SaleConfig>(`/api/admin/events/${id}/sale/close`, {
      method: "POST",
      body: JSON.stringify({ saleGeneration }),
    }),
  beginSaleTransition: (
    id: string,
    input: {
      saleGeneration: string;
      transitionId: string;
      nextSale: {
        saleGeneration: string;
        bookingMode: "DIRECT" | "QUEUED";
        queuePolicy: "FIFO" | "RANDOMIZED_PREQUEUE_FIFO";
        waitingRoomOpensAt: string | null;
        saleOpensAt: string | null;
        saleClosesAt: string | null;
        maxTicketsPerUser: number;
        admissionBatchSize: number;
      };
    },
  ) =>
    request<{ eventId: string; saleGeneration: string; transitionId: string }>(
      `/api/admin/events/${id}/sale-transition`,
      { method: "POST", body: JSON.stringify(input) },
    ),
  queueMetrics: (id: string) => request<QueueMetrics>(`/api/admin/events/${id}/queue-metrics`),
  waitingStatus: (id: string) => request<WaitingRoomStatus>(`/api/events/${id}/waiting-room/me`),
  joinWaitingRoom: (id: string, input: WaitingRoomJoin) =>
    request<WaitingRoomStatus>(`/api/events/${id}/waiting-room/join`, {
      method: "POST",
      body: JSON.stringify(input),
    }),
  createEvent: (input: CreateEventInput) =>
    request<EventDto>("/api/events", { method: "POST", body: JSON.stringify(input) }),
  updateEvent: (id: string, input: UpdateEventInput) =>
    request<EventDto>(`/api/events/${id}`, { method: "PUT", body: JSON.stringify(input) }),
  deleteEvent: (id: string) => request<void>(`/api/events/${id}`, { method: "DELETE" }),
  addSeats: (id: string, seats: number) =>
    request<EventDto>(`/api/events/${id}/add-seats`, { method: "POST", body: JSON.stringify({ seats }) }),
  adminEvents: (page = 1, pageSize = 12) =>
    request<Paginated<EventDto>>(`/api/admin/events${qs({ page, pageSize })}`),

  book: (eventId: string, tickets: number, idempotencyKey: string) =>
    request<BookingDto>(`/api/events/${eventId}/book`, {
      method: "POST",
      body: JSON.stringify({ tickets }),
      headers: { "idempotency-key": idempotencyKey },
    }),
  myBookings: (page = 1, pageSize = 12) =>
    request<Paginated<BookingDto>>(`/api/bookings/me${qs({ page, pageSize })}`),
  cancelBooking: (id: string) =>
    request<BookingDto>(`/api/bookings/${id}/cancel`, { method: "POST", body: JSON.stringify({}) }),
};
