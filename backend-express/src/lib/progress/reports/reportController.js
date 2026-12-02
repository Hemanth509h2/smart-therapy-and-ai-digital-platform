// reportController.js
//
// GET /api/progress-features/reports/:clientId
// Streams a generated PDF back to the browser as a download.
//
// Mounted by src/routes/progress.ts.

import { prisma } from '@/lib/core/db';
import { generateClientReportPdf } from './reportService.js';
import { errorResponse } from '@/lib/http/apiError';
import { send } from '@/lib/http/reply';
import { requireTherapist } from '@/lib/http/progressAuth';
import { clientOfTherapist } from '@/lib/core/ownership';

export async function getReport(req, res) {
  try {
    const { clientId } = req.params;
    if (!clientId || clientId.length > 100) {
      return res.status(400).json({ error: 'clientId is required' });
    }
    // The route's middleware already checked this; the data below is scoped
    // to the calling therapist, so resolve them here too rather than trust
    // that every mount of this handler has the middleware.
    const auth = await requireTherapist(req);
    if (!auth.ok) return send(res, auth.response);
    if (!(await clientOfTherapist(auth.therapist.id, clientId))) {
      return res.status(404).json({ error: 'Client not found' });
    }

    const pdfBuffer = await generateClientReportPdf(prisma, clientId, auth.therapist.id);

    return res
      .status(200)
      .set({
        'Content-Type': 'application/pdf',
        'Content-Disposition': `attachment; filename="progress-report-${clientId}.pdf"`,
      })
      .send(pdfBuffer);
  } catch (error) {
    return send(res, errorResponse(error, 'reportController GET'));
  }
}
