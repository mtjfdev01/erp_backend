import { validate } from "class-validator";
import { TrackTicketDto } from "./track-ticket.dto";

describe("TrackTicketDto", () => {
  it.each(["ISS-HR-2701-0042", "ISS-IT-2701-10000", "TKT-ABCDEF2345"])(
    "accepts ticket tracking code %s",
    async (code) => {
      const dto = Object.assign(new TrackTicketDto(), { code });

      await expect(validate(dto)).resolves.toHaveLength(0);
    },
  );

  it("rejects complaint and display codes", async () => {
    const dto = Object.assign(new TrackTicketDto(), {
      code: "CMP-HR-2701-0042",
    });

    await expect(validate(dto)).resolves.not.toHaveLength(0);
  });
});
