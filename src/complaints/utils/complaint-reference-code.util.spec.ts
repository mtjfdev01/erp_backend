import type { Repository } from "typeorm";
import { Department } from "../../users/user.entity";
import type { Complaint } from "../entities/complaint.entity";
import {
  DEPARTMENT_REFERENCE_CODE_LOOKUP,
  generateComplaintReferenceCode,
} from "./complaint-reference-code.util";

describe("generateComplaintReferenceCode", () => {
  it("formats codes using the UTC month and atomically allocated sequence", async () => {
    const query = jest.fn().mockResolvedValue([{ sequence: "42" }]);
    const repository: Pick<Repository<Complaint>, "query"> = { query };

    const code = await generateComplaintReferenceCode(
      repository,
      "CMP",
      Department.HR,
      new Date("2027-01-01T00:15:00+05:00"),
    );

    expect(code).toBe("CMP-HR-2612-0042");
    expect(query).toHaveBeenCalledWith(
      expect.stringContaining("ON CONFLICT"),
      ["CMP", "HR", "2612"],
    );
  });

  it("expands the sequence beyond four digits without truncation", async () => {
    const query = jest.fn().mockResolvedValue([{ sequence: "10000" }]);
    const repository: Pick<Repository<Complaint>, "query"> = { query };

    const code = await generateComplaintReferenceCode(
      repository,
      "ISS",
      Department.IT,
      new Date("2027-01-01T00:00:00.000Z"),
    );

    expect(code).toBe("ISS-IT-2701-10000");
  });

  it("maps every department to a unique 2-4 letter code", () => {
    const departmentCodes = Object.values(DEPARTMENT_REFERENCE_CODE_LOOKUP);

    expect(departmentCodes).toHaveLength(Object.values(Department).length);
    expect(new Set(departmentCodes).size).toBe(departmentCodes.length);
    expect(departmentCodes.every((code) => /^[A-Z]{2,4}$/.test(code))).toBe(
      true,
    );
  });
});
