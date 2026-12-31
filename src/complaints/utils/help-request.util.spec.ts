import { BadRequestException } from "@nestjs/common";
import { Department } from "../../users/user.entity";
import {
  buildHelpRequestDescription,
  validateHelpRequestDetails,
} from "./help-request.util";

describe("help request update data", () => {
  it("uses request details to calculate priority and preserve the stored description format", () => {
    const details = {
      category: "Electrical",
      problem: "Generator / UPS",
      location: "Head Office, Mian Channu",
      impact: "me" as const,
    };
    const priority = validateHelpRequestDetails(Department.ADMIN, details);

    expect(priority).toBe("medium");
    expect(buildHelpRequestDescription(details, "UPS is offline", priority)).toBe(
      [
        "Category: Electrical",
        "Problem: Generator / UPS",
        "Location: Head Office, Mian Channu",
        "Impact: Only me",
        "First response target: 4h",
        "Resolution target: 3d",
        "",
        "UPS is offline",
      ].join("\n"),
    );
  });

  it("rejects problems that do not belong to the selected queue and category", () => {
    expect(() =>
      validateHelpRequestDetails(Department.IT, {
        category: "Network",
        problem: "Generator / UPS",
        location: "Head Office, Mian Channu",
        impact: "site",
      }),
    ).toThrow(BadRequestException);
  });
});
