import type { BookingDto, EventDto } from "@gather/contracts";

export function BookingDialog(_props: {
  event: EventDto | null;
  open: boolean;
  onClose: () => void;
  onBooked?: (booking: BookingDto) => void;
}) {
  return null;
}
