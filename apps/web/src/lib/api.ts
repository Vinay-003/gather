export const api = {
  register: async (..._args: unknown[]): Promise<never> => { throw new Error("not implemented"); },
  login: async (..._args: unknown[]): Promise<never> => { throw new Error("not implemented"); },
  me: async (..._args: unknown[]): Promise<never> => { throw new Error("not implemented"); },
  listEvents: async (..._args: unknown[]): Promise<never> => { throw new Error("not implemented"); },
  searchEvents: async (..._args: unknown[]): Promise<never> => { throw new Error("not implemented"); },
  getEvent: async (..._args: unknown[]): Promise<never> => { throw new Error("not implemented"); },
  book: async (..._args: unknown[]): Promise<never> => { throw new Error("not implemented"); },
  myBookings: async (..._args: unknown[]): Promise<never> => { throw new Error("not implemented"); },
  cancelBooking: async (..._args: unknown[]): Promise<never> => { throw new Error("not implemented"); },
  createEvent: async (..._args: unknown[]): Promise<never> => { throw new Error("not implemented"); },
  updateEvent: async (..._args: unknown[]): Promise<never> => { throw new Error("not implemented"); },
  deleteEvent: async (..._args: unknown[]): Promise<never> => { throw new Error("not implemented"); },
  addSeats: async (..._args: unknown[]): Promise<never> => { throw new Error("not implemented"); },
  adminEvents: async (..._args: unknown[]): Promise<never> => { throw new Error("not implemented"); },
};

export function setToken(_token: string | null): void { /* stub */ }
export function getToken(): string | null { return null; }
export function onUnauthorized(_handler: () => void): void { /* stub */ }
