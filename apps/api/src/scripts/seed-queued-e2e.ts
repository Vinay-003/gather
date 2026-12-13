import { createPool } from "../infrastructure/db/pool.js";
import { testDatabaseUrl } from "../../tests/database-url.js";

const pool = createPool(testDatabaseUrl(), 1);
const eventId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const saleGeneration = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

try {
  await pool.query(
    `INSERT INTO events(id,code,name,venue,category,starts_at,price_paise,capacity,available_seats,description)
     VALUES($1,'QUEUE-E2E','Queue Journey Test','Local Test Hall','CONCERT',now()+interval '1 day',10000,20,20,'Disposable local browser fixture')
     ON CONFLICT(id) DO UPDATE SET deleted_at=NULL, starts_at=now()+interval '1 day', capacity=20, available_seats=20`,
    [eventId],
  );
  await pool.query(
    `INSERT INTO event_sales(event_id,sale_generation,is_current,booking_mode,queue_policy,sale_status,
       waiting_room_opens_at,sale_opens_at,sale_closes_at,max_tickets_per_user,admission_batch_size)
     VALUES($1,$2,true,'QUEUED','FIFO','SALE_OPEN',now()-interval '1 hour',now()-interval '30 minutes',
       now()+interval '1 hour',4,5)
     ON CONFLICT(event_id,sale_generation) DO UPDATE SET is_current=true, booking_mode='QUEUED',
       queue_policy='FIFO', sale_status='SALE_OPEN', waiting_room_opens_at=now()-interval '1 hour',
       sale_opens_at=now()-interval '30 minutes', sale_closes_at=now()+interval '1 hour'`,
    [eventId, saleGeneration],
  );
  await pool.query("UPDATE event_sales SET is_current=false WHERE event_id=$1 AND sale_generation<>$2", [
    eventId,
    saleGeneration,
  ]);
} finally {
  await pool.end();
}
