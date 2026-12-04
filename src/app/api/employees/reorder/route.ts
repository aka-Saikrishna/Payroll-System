import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { requireRole, handleApiError, ApiError } from "@/lib/api-helpers";
import { writeAuditLog } from "@/lib/audit";
import { z } from "zod";

const reorderSchema = z.object({
  /** Employee ids in the order they should appear, top first. */
  orderedIds: z.array(z.string()).min(1, "No employees to reorder"),
  company: z.string().default("VPPL"),
});

export async function POST(request: NextRequest) {
  try {
    const session = await requireRole(["ADMIN", "PAYROLL_MANAGER"]);
    const body = reorderSchema.parse(await request.json());

    // Only reorder employees of this company — ids from elsewhere are ignored
    // rather than silently renumbered.
    const owned = await prisma.employee.findMany({
      where: { id: { in: body.orderedIds }, company: body.company },
      select: { id: true },
    });
    if (owned.length === 0) throw new ApiError(400, "No matching employees for this company");
    const ownedIds = new Set(owned.map((e) => e.id));

    // Positions start at 1: 0 is the untouched default, so anyone not in this
    // list sorts above the arranged rows rather than silently among them.
    const updates = body.orderedIds
      .filter((id) => ownedIds.has(id))
      .map((id, index) =>
        prisma.employee.update({ where: { id }, data: { displayOrder: index + 1 } })
      );

    await prisma.$transaction(updates);

    writeAuditLog({
      userId: session.sub,
      action: "EMPLOYEE_ORDER_UPDATED",
      entity: "Employee",
      entityId: body.company,
      newValue: { company: body.company, reordered: updates.length },
    });

    return NextResponse.json({ reordered: updates.length });
  } catch (error) {
    return handleApiError(error);
  }
}
