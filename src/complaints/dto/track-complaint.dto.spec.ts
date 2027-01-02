import { validate } from "class-validator";
import { TrackComplaintDto } from "./track-complaint.dto";

describe("TrackComplaintDto", () => {
  it("accepts complaint codes with expanded sequence numbers", async () => {
    const dto = Object.assign(new TrackComplaintDto(), {
      code: "CMP-PROC-2701-9223372036854775807",
    });

    await expect(validate(dto)).resolves.toHaveLength(0);
  });
});
