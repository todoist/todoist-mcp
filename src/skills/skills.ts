import { createSkillsRegistrar, type McpSkill } from '@todoist/mcp-core/skills'
import { CATALOGUE_CACHE_HINT } from '../utils/constants.js'
import { filterQueries } from './filter-queries.js'
import { planMyDay } from './plan-my-day.js'
import { productivityReview } from './productivity-review.js'
import { templates } from './templates.js'

/** Every skill the server serves. */
const registeredSkills: readonly McpSkill[] = [
    planMyDay,
    productivityReview,
    templates,
    filterQueries,
]

/**
 * Serve the skills on a server: the `skills/list` and `skills/get` methods, a `skill://` resource
 * template for the files, and the extension in the server's capabilities. Must run before the
 * server connects.
 *
 * One registrar serves every server `getMcpServer` builds, including the one the HTTP transport
 * builds per request, so the files are hashed once. The skills change only with a deploy, like
 * the rest of the catalogue, so they share its cache hint.
 */
const registerSkills = createSkillsRegistrar(registeredSkills, { cacheHint: CATALOGUE_CACHE_HINT })

export { registerSkills, registeredSkills }
