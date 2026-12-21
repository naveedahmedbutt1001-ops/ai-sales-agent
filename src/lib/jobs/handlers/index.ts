import "server-only";
import type { JobType } from "@/lib/jobs/queue";
import type { JobHandler } from "@/lib/jobs/runner";
import { analyzeBusiness, generateIcp, researchCompetitors } from "@/lib/jobs/handlers/business";
import { enrichCompany, runDiscovery, scoreLeadJob, verifyContact } from "@/lib/jobs/handlers/discovery";
import { generateEmails, prepareCampaign, researchProspect } from "@/lib/jobs/handlers/outreach";
import { sendEmail } from "@/lib/jobs/handlers/sending";
import { classifyReply, syncInbox } from "@/lib/jobs/handlers/inbox";
import { analyticsSnapshot, bookMeeting } from "@/lib/jobs/handlers/misc";

export const HANDLERS: Partial<Record<JobType, JobHandler>> = {
  "business.analyze": analyzeBusiness,
  "business.competitors": researchCompetitors,
  "icp.generate": generateIcp,
  "discovery.run": runDiscovery,
  "company.enrich": enrichCompany,
  "contact.verify": verifyContact,
  "lead.score": scoreLeadJob,
  "prospect.research": researchProspect,
  "campaign.prepare": prepareCampaign,
  "email.generate": generateEmails,
  "email.send": sendEmail,
  "inbox.sync": syncInbox,
  "reply.classify": classifyReply,
  "meeting.book": bookMeeting,
  "analytics.snapshot": analyticsSnapshot,
};
