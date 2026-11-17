// @rag/bookings — the bookings application's domain logic (D-032).
//
// Two callers, one set of functions: the admin Route Handlers in apps/web, and
// (from Phase 6) the chatbot's tool executor in @rag/pipeline. Neither one
// reaches the other over HTTP. Like @rag/pipeline, this package has no req, no
// res and no status codes of its own. It throws errors that CARRY a status, and
// apps/web/lib/route.ts maps them.
//
// Server-only through @rag/db, which imports `server-only`. A Client Component
// that imports this package is a build error, the same as for @rag/db
// (CLAUDE.md rule 2).
//
// Reading order:
//
//   constants.ts   the limits
//   validate.ts    pure input checks, and the tenant's "today"
//   errors.ts      400, 409, 404
//   bookings.ts    availability, the admin list, create, cancel; room
//                  availability, several rooms at once, quotes
//   accommodations.ts   rooms and their rates, for staff (per_room)
//   images.ts      room photos in Storage, for staff (per_room)
//   calendar.ts    holiday and peak days, read by unit_price() (customer booking)
//   occupancy.ts   the staff calendar: each date's state, from schema-calendar.sql (D-103)
//   requests.ts    the public booking page's reads and its one write; staff
//                  confirm or decline a request (customer booking)
//   staff-stay.ts  a stay booked by staff on the booking page's rules, with Walk in (D-111)
//   stay-detail.ts one stay for its staff page: nights, money, proofs, changes, history (D-114)
//   stay-notes.ts  staff notes on a stay, many per stay; add, delete your own (D-132)
//   guest.ts       the guest's own stay, by reference + email or phone (manage booking)
//   payments.ts    a guest's proof of payment: checked, uploaded, submitted (manage booking)
//   payment-review.ts  staff: the queue, signed proof URLs, verify/reject, refunds, settings, a stay's history
//   changes.ts     cancel and reschedule requests: the guest asks, staff decide (manage booking)
//   attention.ts   what waits on staff now, three counts for the sidebar (notifications)
//   push-devices.ts  a member's own devices for push (notifications)
//   notifications.ts the Notifications item: this member's feed and read marks
//   notify.ts      the drain: the outbox → each device's push service (notifications)
//   guest-mail.ts  the guest's emails: the mail outbox → the guest (D-181)

export {
  MAX_AVAILABILITY_DAYS,
  MAX_AVAILABILITY_ROWS,
  MAX_CALENDAR_DAYS,
  MAX_LIST_DAYS,
  MAX_GUEST_NAME,
  MAX_GUEST_PHONE,
  MAX_IMAGE_BYTES,
  MAX_IMAGE_EDGE,
  MAX_IMAGES_PER_UNIT,
  MAX_NOTES,
  MAX_PRICE,
  MAX_UNIT_DESCRIPTION,
  MAX_UNIT_NAME,
  MAX_UNITS_PER_BOOKING,
  DEFAULT_EXTRA_PERSON_RATE,
  DEFAULT_MAX_CAPACITY,
  DEFAULT_STANDARD_CAPACITY,
  MAX_BOOKING_ADVANCE_DAYS,
  MAX_CALENDAR_LABEL,
  MAX_OPEN_REQUESTS_PER_CONTACT,
  MAX_REQUEST_EMAIL,
  MAX_REQUEST_NAME,
  MAX_REQUEST_NOTES,
  MAX_REQUEST_ROWS,
  MAX_STAY_NIGHTS,
  MIN_REQUEST_NAME,
  IMAGE_BUCKET,
  PHOTO_CACHE_SECONDS,
} from './constants.js';
export {
  BookingConflictError,
  BookingInputError,
  BookingLimitError,
  BookingsNotEnabledError,
  PerRoomOnlyError,
} from './errors.js';
export {
  bookingsConfig,
  cancelBooking,
  confirmBooking,
  checkAvailability,
  checkPricedAvailability,
  checkRoomAvailability,
  createBooking,
  createBookings,
  listBookings,
  listRooms,
  listSlots,
  listUnits,
  quote,
  requirePerRoom,
} from './bookings.js';
export {
  createAccommodation,
  getAccommodation,
  listAccommodations,
  setRates,
  updateAccommodation,
} from './accommodations.js';
export { addImage, listImages, moveImage, removeImage, roomPhotos, setImageOrder, unitPhotos } from './images.js';
export { createPromo, deletePromo, listPromos, retirePromo, updatePromo } from './promos.js';
export { bookingPage, cancelStay, confirmRequest, declineRequest, hasBookingPage, listRequests, quoteRequest, requestBooking, roomChoices, fullNights } from './requests.js';
export { createStaffStay, quoteStaffStay, type NewStaffStay } from './staff-stay.js';
export { stayDetail, type StayDetail } from './stay-detail.js';
export { addStayNote, deleteStayNote, listStayNotes, MAX_STAY_NOTE, type StayNote } from './stay-notes.js';
export { MAX_MOVE_NOTE, moveOptions, moveStay, type MoveOptions, type MoveRoom } from './room-move.js';
export { addUnitRoom, deleteUnitRoom, MAX_ROOM_NAME, roomCounts, updateUnitRoom } from './unit-rooms.js';
export { copyCalendarDays, listCalendar, removeCalendarDay, setCalendarDay } from './calendar.js';
export { guestStatus, guestStay, MAX_GUEST_CONTACT, MAX_GUEST_REFERENCE, parseGuestStay } from './guest.js';
export { expireDueStays } from './deadlines.js';
export { decideChange, listChanges, requestChange, withdrawChange } from './changes.js';
export type { ChangeInput, ChangeQuote, ChangeRow } from './changes.js';
export { attentionCounts } from './attention.js';
export type { AttentionCounts } from './attention.js';
export { drainNotifications, pushMessage } from './notify.js';
export { drainGuestMail, guestMailMessage } from './guest-mail.js';
export type { GuestMailDrainResult, MailClaimRow } from './guest-mail.js';
export type { DrainResult, NotifyKind, PushMessage } from './notify.js';
export { deviceCount, deviceOf, removeAllDevices, removeDevice, saveDevice } from './push-devices.js';
export { markNotificationsRead, NOTIFICATION_PAGE_ITEMS, NOTIFICATION_POLL_ITEMS, notificationFeed, parseFeed } from './notifications.js';
export type { NotificationFeed, NotificationItem } from './notifications.js';
export type { DeviceInput } from './push-devices.js';
export type { ChangeTerms, GuestChange, GuestPayment, GuestStatus, GuestStay, PaymentStatus, PayMethod, StayPayment } from './guest.js';
export { checkProof, MAX_PAYER_REFERENCE, MAX_PROOF_BYTES, MAX_PROOF_EDGE, PROOF_BUCKET, PROOF_RETENTION_DAYS, sniffProofType, submitProof } from './payments.js';
export type { ProofInput, ProofType } from './payments.js';
export {
  fromConfig as paymentSettingsFromConfig,
  listPayments,
  MAX_PAYMENT_ROWS,
  paymentSettings,
  PROOF_URL_SECONDS,
  proofUrl,
  recordRefund,
  reviewPayment,
  setPaymentSettings,
  stayHistory,
  stayPayment,
  toConfig as paymentSettingsToConfig,
} from './payment-review.js';
export type { PaymentRow, PaymentSettings, Review, StayEvent } from './payment-review.js';
export { closedDays } from './closed.js';
export { calendarDayBookings, calendarDays, calendarSlots } from './occupancy.js';
export { addDays, freeGuestsWords, isIsoDate, lastBookingDate, localDate, normaliseEmail, normalisePhone, parseRequest, partyWords, paymentFlow, sniffImageType, validateRange } from './validate.js';

export type {
  Accommodation,
  AccommodationInput,
  BookingGroup,
  NewPromo,
  Promo,
  PromoForStay,
  PromoKind,
  BookingPage,
  PaymentFlow,
  BookingRequest,
  BookingStatus,
  CalendarDay,
  DayBooking,
  DaySlotBooking,
  OccupancyDay,
  OccupancySlot,
  OccupancyState,
  BookingSummary,
  BookingTenant,
  BookingType,
  BookingsConfig,
  ImageSummary,
  NewBooking,
  Quote,
  RateSummary,
  RequestLine,
  RequestQuote,
  RoomChoice,
  RequestReceipt,
  RateKind,
  RoomAvailability,
  SlotAvailability,
  SlotAdmin,
  SlotSummary,
  UnitRoom,
  UnitSummary,
} from './types.js';
export { createSlot, deleteSlot, listSlotsAdmin, updateSlot } from './slots.js';
