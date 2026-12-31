import { customType, timestamp } from "drizzle-orm/pg-core";

export const tstz = (name: string) => timestamp(name, { withTimezone: true, mode: "date" });

export const createdAt = () => tstz("created_at").notNull().defaultNow();

export const updatedAt = () =>
  tstz("updated_at")
    .notNull()
    .defaultNow()
    .$onUpdate(() => new Date());

/** A jsonb column whose TypeScript value is the JSON text, as Better Auth reads and writes it. */
export const jsonText = customType<{ data: string; driverData: unknown }>({
  dataType: () => "jsonb",
  toDriver: (value) => value,
  // The driver has already parsed the jsonb value.
  fromDriver: (value) => JSON.stringify(value),
});
