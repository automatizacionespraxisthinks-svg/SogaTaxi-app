CREATE INDEX "driver_devices_token_idx" ON "driver_devices" USING btree ("refresh_token_hash");--> statement-breakpoint
CREATE INDEX "driver_shifts_vehicle_idx" ON "driver_shifts" USING btree ("vehicle_id","started_at");--> statement-breakpoint
CREATE INDEX "ride_status_history_at_idx" ON "ride_status_history" USING btree ("at");--> statement-breakpoint
CREATE INDEX "rides_created_idx" ON "rides" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "rides_driver_assigned_idx" ON "rides" USING btree ("driver_id","assigned_at");