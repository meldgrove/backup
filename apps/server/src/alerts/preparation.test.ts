import { expect, it } from "vitest";
import { nextDeadline } from "./preparation";

it.each([
  ["2027-03-27T01:25:00Z", "2027-03-28T01:25:00Z"], // 03:25 after the jump
  ["2027-03-28T01:15:00Z", "2027-03-28T01:25:00Z"],
  ["2027-03-28T01:25:00Z", "2027-03-29T00:25:00Z"],
  ["2027-10-30T00:25:00Z", "2027-10-31T00:25:00Z"], // first 02:25
  ["2027-10-31T00:25:00Z", "2027-11-01T01:25:00Z"],
  ["2027-10-31T01:15:00Z", "2027-11-01T01:25:00Z"],
])("plans a single local preparation deadline after %s", (after, expected) => {
  expect(nextDeadline("02:25", new Date(after), "Europe/Berlin")).toEqual(new Date(expected));
});
