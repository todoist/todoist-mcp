import {
    formatUserShortName,
    type PersonalProject,
    type TodoistApi,
    type WorkspaceProject,
} from '@todoist/sdk'
import { AmbiguousUserError } from '../tool-execution-error.js'
import { fetchAllPages } from '../tool-helpers.js'
import { toComparablePersonName } from './person-names.js'
import { ToolNames } from './tool-names.js'

export type ResolvedUser = {
    userId: string
    displayName: string
    email: string
}

export type ProjectCollaborator = {
    id: string
    name: string
    email: string
}

/**
 * A reference that fits several people: the first few, enough to name in its
 * error, and how many it fits in all. Kept to that because it is cached per
 * reference, and a short partial name can fit much of a large workspace.
 */
type AmbiguousMatch = { named: ResolvedUser[]; total: number }

/** What a reference resolves to: one user, several people, or nobody. */
type UserMatch = ResolvedUser | AmbiguousMatch | null

const CACHE_TTL = 5 * 60 * 1000 // 5 minutes
const MAX_USER_RESOLUTION_CACHE_ENTRIES = 10_000
const MAX_COLLABORATORS_CACHE_ENTRIES = 1_000
// How many of the people an ambiguous reference fits its error names.
const MAX_NAMED_MATCHES = 5

/**
 * Names each person in double quotes, which the batch failure log redacts, and
 * by ID, which settles the choice. Emails are left out: the `strip_emails`
 * feature hides them from some clients, and it doesn't reach error messages.
 */
function describeAmbiguousReference(reference: string, { named, total }: AmbiguousMatch): string {
    const people = named.map((user) => `${quote(user.displayName)} (ID ${user.userId})`).join(', ')
    const unnamed = total - named.length
    const list = unnamed > 0 ? `${people} and ${unnamed} more` : people
    const next =
        unnamed > 0
            ? `Retry with the ID of the one you mean, or search for them with ${ToolNames.FIND_PROJECT_COLLABORATORS}.`
            : 'Retry with the ID of the one you mean.'
    return `${quote(reference)} matches ${total} people: ${list}. ${next}`
}

/**
 * Wraps text in double quotes, turning any inside it into single quotes: one
 * stray double quote would pair the log redactor's delimiters wrongly and leave
 * the names between them readable.
 */
function quote(text: string): string {
    return `"${text.replaceAll('"', "'")}"`
}

type CacheEntry<T> = {
    result: T
    timestamp: number
}

/**
 * A bounded, TTL-aware LRU cache. Expired entries are removed when read and
 * when space is needed; the least recently used live entry is then evicted.
 */
export class BoundedTtlCache<T> {
    private readonly entries = new Map<string, CacheEntry<T>>()

    constructor(
        private readonly maxEntries: number,
        private readonly ttl: number,
    ) {}

    get(key: string): T | undefined {
        const entry = this.entries.get(key)
        if (!entry) return undefined

        if (Date.now() - entry.timestamp >= this.ttl) {
            this.entries.delete(key)
            return undefined
        }

        // Reinsert so Map insertion order tracks least- to most-recent use.
        this.entries.delete(key)
        this.entries.set(key, entry)
        return entry.result
    }

    set(key: string, result: T): void {
        // Replacing an entry must not consume another cache slot.
        this.entries.delete(key)

        if (this.entries.size >= this.maxEntries) {
            this.pruneExpiredEntries()
        }
        if (this.entries.size >= this.maxEntries) {
            const oldestKey = this.entries.keys().next().value
            if (oldestKey !== undefined) this.entries.delete(oldestKey)
        }

        this.entries.set(key, { result, timestamp: Date.now() })
    }

    clear(): void {
        this.entries.clear()
    }

    get size(): number {
        return this.entries.size
    }

    private pruneExpiredEntries(): void {
        const now = Date.now()
        for (const [key, entry] of this.entries) {
            if (now - entry.timestamp >= this.ttl) {
                this.entries.delete(key)
            }
        }
    }
}

// User resolution cache for performance with TTL.
const userResolutionCache = new BoundedTtlCache<UserMatch>(
    MAX_USER_RESOLUTION_CACHE_ENTRIES,
    CACHE_TTL,
)

// Project and aggregate collaborator caches store larger result sets, so use a lower limit.
const collaboratorsCache = new BoundedTtlCache<ProjectCollaborator[]>(
    MAX_COLLABORATORS_CACHE_ENTRIES,
    CACHE_TTL,
)

// Collaborator fetches still running, by cache key, so concurrent lookups share
// one. Entries are removed as soon as their fetch settles.
const inFlightCollaborators = new Map<string, Promise<ProjectCollaborator[]>>()

/**
 * Returns the fetch already running for `cacheKey`, or starts one. A batch looks
 * collaborators up in parallel, before the first fetch has filled the cache, so
 * without this each item sends the same requests again.
 */
function shareInFlight(
    cacheKey: string,
    fetch: () => Promise<ProjectCollaborator[]>,
): Promise<ProjectCollaborator[]> {
    const pending = inFlightCollaborators.get(cacheKey)
    if (pending) return pending

    const request = fetch().finally(() => {
        if (inFlightCollaborators.get(cacheKey) === request) {
            inFlightCollaborators.delete(cacheKey)
        }
    })
    inFlightCollaborators.set(cacheKey, request)
    return request
}

/**
 * Numeric and alphanumeric IDs, but not obvious user names. A user ID is still
 * looked up, because callers need the user's real email: Todoist filters such as
 * `assigned to:` match an email or name, never an ID. An ID that matches nobody
 * is returned as given, not tried as a name.
 */
function isUserIdLike(input: string): boolean {
    return (
        /^[0-9]+$/.test(input) ||
        (/^[a-f0-9-]{8,}$/i.test(input) && input.includes('-')) ||
        (/^[a-z0-9_]{6,}$/i.test(input) && !/^[a-z]+[\s-]/.test(input) && /[0-9_]/.test(input))
    )
}

/**
 * Finds the collaborators a reference names exactly: an ID, then (unless it
 * looks like an ID) a name or an email, ignoring case, and accents in names
 * (see {@link toComparablePersonName}). Usually one person, but two different
 * people can share a full name, and then both are returned so the caller
 * doesn't guess between them.
 */
function findCollaborators(
    collaborators: ProjectCollaborator[],
    input: string,
): ProjectCollaborator[] {
    const byId = collaborators.find((c) => c.id === input)
    if (byId || isUserIdLike(input)) {
        return byId ? [byId] : []
    }

    const searchTerm = input.toLowerCase()
    const name = toComparablePersonName(input)
    const byName = collaborators.filter((c) => toComparablePersonName(c.name) === name)
    if (byName.length > 0) return byName

    const byEmail = collaborators.find((c) => c.email.toLowerCase() === searchTerm)
    return byEmail ? [byEmail] : []
}

/**
 * Everyone whose name contains `input`, or failing that whose email does,
 * ignoring case, and accents in names, and counting a person once however many
 * projects they share. Only one match settles a partial reference: with more,
 * "Ann" could mean "Joanne" as easily as "Ann Lee".
 */
function findPartialMatches(
    collaborators: ProjectCollaborator[],
    input: string,
): ProjectCollaborator[] {
    const searchTerm = input.toLowerCase()
    const name = toComparablePersonName(input)
    const byName = collaborators.filter((c) => toComparablePersonName(c.name).includes(name))
    const matches =
        byName.length > 0
            ? byName
            : collaborators.filter((c) => c.email.toLowerCase().includes(searchTerm))
    return [...new Map(matches.map((c) => [c.id, c])).values()]
}

/** One person settles a reference; several are named so the caller can pick. */
function toUserMatch(matches: ProjectCollaborator[]): UserMatch {
    const [onlyMatch] = matches
    if (matches.length > 1) {
        return {
            named: matches.slice(0, MAX_NAMED_MATCHES).map(toResolvedUser),
            total: matches.length,
        }
    }
    return onlyMatch ? toResolvedUser(onlyMatch) : null
}

function toResolvedUser(collaborator: ProjectCollaborator): ResolvedUser {
    return {
        userId: collaborator.id,
        displayName: collaborator.name,
        email: collaborator.email,
    }
}

// Each client's current user ID, by client, shared by lookups running at once.
const cacheScopesByClient = new WeakMap<TodoistApi, Promise<string | null>>()

/** Keyword that resolves to the current authenticated user. */
export const SELF_USER_KEYWORD = 'me' as const

export class UserResolver {
    /**
     * Resolve a user name or ID to a user ID by looking up collaborators across all shared projects.
     * Supports exact name matches, partial matches, email matches, and the "me" keyword.
     *
     * @throws AmbiguousUserError when a reference fits more than one person: a
     * partial name or email, or a full name two people share
     */
    async resolveUser(client: TodoistApi, nameOrId: string): Promise<ResolvedUser | null> {
        const match = await this.matchUser(client, nameOrId)
        if (match && 'named' in match) {
            // Thrown rather than resolving to nobody, so the caller can say who the
            // reference could mean instead of reporting the person as unknown.
            throw new AmbiguousUserError(describeAmbiguousReference(nameOrId.trim(), match))
        }
        return match
    }

    private async matchUser(client: TodoistApi, nameOrId: string): Promise<UserMatch> {
        // Input validation
        if (!nameOrId || nameOrId.trim().length === 0) {
            return null
        }

        const trimmedInput = nameOrId.trim()

        // Handle "me" keyword — resolve to the current authenticated user
        // Case-insensitive: LLMs may send "Me", "ME", etc.
        // Not cached because it always reflects the current authenticated user
        if (trimmedInput.toLowerCase() === SELF_USER_KEYWORD) {
            try {
                const currentUser = await client.getUser()
                return {
                    userId: currentUser.id,
                    displayName: currentUser.fullName,
                    email: currentUser.email,
                }
            } catch (_error) {
                return null
            }
        }

        const looksLikeUserId = isUserIdLike(trimmedInput)
        const unmatched: ResolvedUser | null = looksLikeUserId
            ? { userId: trimmedInput, displayName: trimmedInput, email: trimmedInput }
            : null

        const cacheScope = await this.getCacheScope(client)
        const cacheKey = this.getCacheKey(cacheScope, `user_${trimmedInput}`)
        const cached = cacheKey ? userResolutionCache.get(cacheKey) : undefined
        if (cached !== undefined) return cached

        const cacheResult = (result: UserMatch) => {
            if (cacheKey) {
                userResolutionCache.set(cacheKey, result)
            }
            return result
        }

        try {
            // Get all collaborators from shared projects
            let allCollaborators = await this.getAllCollaborators(client, cacheScope)

            // Try to get current user and prepend to collaborators list
            // This ensures the current user is found even if they have no shared projects
            try {
                const currentUser = await client.getUser()
                if (currentUser) {
                    const currentUserAsCollaborator: ProjectCollaborator = {
                        id: currentUser.id,
                        name: currentUser.fullName,
                        email: currentUser.email,
                    }
                    // Only add if not already in the list
                    if (!allCollaborators.some((c) => c.id === currentUser.id)) {
                        allCollaborators = [currentUserAsCollaborator, ...allCollaborators]
                    }
                }
            } catch (_error) {
                // Continue with collaborators only if getUser fails
            }

            if (allCollaborators.length === 0) {
                return cacheResult(unmatched)
            }

            const exactMatches = findCollaborators(allCollaborators, trimmedInput)
            if (exactMatches.length > 0 || looksLikeUserId) {
                return cacheResult(toUserMatch(exactMatches) ?? unmatched)
            }

            return cacheResult(toUserMatch(findPartialMatches(allCollaborators, trimmedInput)))
        } catch (_error) {
            // If we can't fetch collaborators, a name resolves to nothing rather
            // than a guess, and an ID is returned as given
            return cacheResult(unmatched)
        }
    }

    /**
     * Resolves a user among one project's collaborators, matching only an ID, a
     * full name or an email exactly. Returns null for anything else, including
     * "me" and partial names, so the caller can fall back to {@link resolveUser}.
     *
     * A partial name is left to the account-wide lookup because it prefers an
     * exact match on any shared project, and a partial match here would hide
     * that person behind someone with a similar name.
     *
     * @throws AmbiguousUserError when two people on the project share the full
     * name. They are named from this project alone, so the error lists only
     * people the task can go to, without reading every shared project.
     */
    async resolveProjectCollaborator(
        client: TodoistApi,
        projectId: string,
        nameOrId: string,
    ): Promise<ResolvedUser | null> {
        const trimmedInput = nameOrId.trim()
        if (!trimmedInput || trimmedInput.toLowerCase() === SELF_USER_KEYWORD) {
            return null
        }

        const collaborators = await this.getProjectCollaborators(client, projectId)
        const match = toUserMatch(findCollaborators(collaborators, trimmedInput))
        if (match && 'named' in match) {
            throw new AmbiguousUserError(describeAmbiguousReference(trimmedInput, match))
        }
        return match
    }

    /**
     * Validate that a user is a collaborator on a specific project
     */
    async validateProjectCollaborator(
        client: TodoistApi,
        projectId: string,
        userId: string,
    ): Promise<boolean> {
        try {
            const collaborators = await this.getProjectCollaborators(client, projectId)
            return collaborators.some((collaborator) => collaborator.id === userId)
        } catch (_error) {
            return false
        }
    }

    /**
     * Get collaborators for a specific project
     */
    async getProjectCollaborators(
        client: TodoistApi,
        projectId: string,
        cacheScope?: string | null,
    ): Promise<ProjectCollaborator[]> {
        const resolvedCacheScope =
            cacheScope === undefined ? await this.getCacheScope(client) : cacheScope
        const cacheKey = this.getCacheKey(resolvedCacheScope, `project_${projectId}`)
        const cached = cacheKey ? collaboratorsCache.get(cacheKey) : undefined
        if (cached !== undefined) return cached
        if (!cacheKey) return this.fetchProjectCollaborators(client, projectId, cacheKey)

        return shareInFlight(cacheKey, () =>
            this.fetchProjectCollaborators(client, projectId, cacheKey),
        )
    }

    private async fetchProjectCollaborators(
        client: TodoistApi,
        projectId: string,
        cacheKey: string | null,
    ): Promise<ProjectCollaborator[]> {
        try {
            // Paginated: a large project's later collaborators would otherwise be
            // missing, so they could neither be validated as assignees nor named.
            const collaborators: ProjectCollaborator[] = await fetchAllPages({
                apiMethod: (args: { cursor?: string | null; limit?: number }) =>
                    client.getProjectCollaborators(projectId, args),
            })

            const validCollaborators = collaborators.filter((c) => c?.id && c.name && c.email)

            if (cacheKey) {
                collaboratorsCache.set(cacheKey, validCollaborators)
            }

            return validCollaborators
        } catch (_error) {
            // Return empty array on error, don't cache failed requests
            return []
        }
    }

    /**
     * Get all collaborators from all shared projects, deduplicated by user ID.
     */
    async getAllCollaborators(
        client: TodoistApi,
        cacheScope?: string | null,
    ): Promise<ProjectCollaborator[]> {
        const resolvedCacheScope =
            cacheScope === undefined ? await this.getCacheScope(client) : cacheScope
        const cacheKey = this.getCacheKey(resolvedCacheScope, 'all_collaborators')
        const cached = cacheKey ? collaboratorsCache.get(cacheKey) : undefined
        if (cached !== undefined) return cached
        if (!cacheKey) return this.fetchAllCollaborators(client, resolvedCacheScope, cacheKey)

        return shareInFlight(cacheKey, () =>
            this.fetchAllCollaborators(client, resolvedCacheScope, cacheKey),
        )
    }

    private async fetchAllCollaborators(
        client: TodoistApi,
        resolvedCacheScope: string | null,
        cacheKey: string | null,
    ): Promise<ProjectCollaborator[]> {
        try {
            // Get all projects to find shared ones (paginated — accounts with
            // more than one page of projects would otherwise miss collaborators
            // from later pages).
            const projects: (PersonalProject | WorkspaceProject)[] = await fetchAllPages({
                apiMethod: client.getProjects.bind(client),
                args: {},
            })
            const sharedProjects = projects.filter((p) => p.isShared)

            if (sharedProjects.length === 0) {
                const result: ProjectCollaborator[] = []
                if (cacheKey) {
                    collaboratorsCache.set(cacheKey, result)
                }
                return result
            }

            // Collect all collaborators from shared projects in parallel
            const allCollaborators: ProjectCollaborator[] = []
            const seenIds = new Set<string>()

            const collaboratorPromises = sharedProjects.map((project) =>
                this.getProjectCollaborators(client, project.id, resolvedCacheScope),
            )

            const collaboratorResults = await Promise.allSettled(collaboratorPromises)

            for (const result of collaboratorResults) {
                if (result.status === 'fulfilled') {
                    for (const collaborator of result.value) {
                        if (collaborator && !seenIds.has(collaborator.id)) {
                            allCollaborators.push(collaborator)
                            seenIds.add(collaborator.id)
                        }
                    }
                }
                // Skip failed projects, continue with others
            }

            if (cacheKey) {
                collaboratorsCache.set(cacheKey, allCollaborators)
            }

            return allCollaborators
        } catch (_error) {
            // Return empty array on error, don't cache failed requests
            return []
        }
    }

    /**
     * Short display names ("Ada L."), keyed by user ID, for the collaborators of
     * the given projects, abbreviated the same way the Todoist CLI shows them. A
     * project whose collaborators can't be fetched contributes no names, so
     * naming people never fails the tool that asked.
     *
     * Pass the current user's ID as `cacheScope` when it is already known, to
     * save fetching the user again.
     */
    async getUserShortNames(
        client: TodoistApi,
        projectIds: Iterable<string>,
        cacheScope?: string | null,
    ): Promise<Map<string, string>> {
        const names = new Map<string, string>()
        const uniqueProjectIds = [...new Set(projectIds)]
        if (uniqueProjectIds.length === 0) return names

        const resolvedCacheScope =
            cacheScope === undefined ? await this.getCacheScope(client) : cacheScope
        const collaboratorLists = await Promise.all(
            uniqueProjectIds.map((projectId) =>
                this.getProjectCollaborators(client, projectId, resolvedCacheScope),
            ),
        )
        for (const collaborator of collaboratorLists.flat()) {
            if (!names.has(collaborator.id)) {
                names.set(collaborator.id, formatUserShortName(collaborator.name))
            }
        }
        return names
    }

    /**
     * The current user's ID, which keys every cache entry so accounts never share
     * one. Looked up once per client: the ID behind a client's token never changes,
     * and asking again on every collaborator lookup cost a request each time. A
     * failed lookup is not kept, so the next call tries again.
     */
    private async getCacheScope(client: TodoistApi): Promise<string | null> {
        const known = cacheScopesByClient.get(client)
        if (known) return known

        const lookup = client.getUser().then(
            (currentUser) => currentUser?.id ?? null,
            () => null,
        )
        cacheScopesByClient.set(client, lookup)
        const scope = await lookup
        if (scope === null && cacheScopesByClient.get(client) === lookup) {
            cacheScopesByClient.delete(client)
        }
        return scope
    }

    private getCacheKey(cacheScope: string | null, cacheKey: string): string | null {
        return cacheScope ? `${cacheScope}:${cacheKey}` : null
    }

    /**
     * Clear all caches - useful for testing
     */
    clearCache(): void {
        userResolutionCache.clear()
        collaboratorsCache.clear()
        inFlightCollaborators.clear()
    }
}

// Export singleton instance
export const userResolver = new UserResolver()

/**
 * Short display names for the assignees of `tasks`, keyed by user ID. Only
 * projects with an assigned task are looked up, so a list without assignees
 * costs no extra requests. `cacheScope` is as for
 * {@link UserResolver.getUserShortNames}.
 */
export function getAssigneeShortNames(
    client: TodoistApi,
    tasks: { projectId: string; responsibleUid?: string }[],
    cacheScope?: string | null,
): Promise<Map<string, string>> {
    return userResolver.getUserShortNames(
        client,
        tasks.filter((task) => task.responsibleUid).map((task) => task.projectId),
        cacheScope,
    )
}

// Legacy function for backwards compatibility
export async function resolveUserNameToId(
    client: TodoistApi,
    nameOrId: string,
): Promise<ResolvedUser | null> {
    return userResolver.resolveUser(client, nameOrId)
}

/**
 * Resolve a list of user references — IDs, emails, full names, or the "me"
 * keyword — to users, in one pass.
 *
 * Order of the input is preserved and duplicates are collapsed, so callers can
 * hand the result straight to an API that expects a recipient list. Every
 * reference that cannot be resolved is reported in a single error rather than
 * failing on the first one, so the caller learns about all the bad references
 * at once.
 *
 * @param client - Todoist API client
 * @param refs - User references to resolve
 * @returns The resolved users, deduplicated by user ID
 * @throws Error naming every reference that could not be resolved
 */
export async function resolveUserRefs(client: TodoistApi, refs: string[]): Promise<ResolvedUser[]> {
    const seenRefs = new Set<string>()
    const seenUserIds = new Set<string>()
    const resolved: ResolvedUser[] = []
    const unresolved: string[] = []
    const ambiguous: string[] = []

    // Resolved one at a time on purpose: the first lookup populates the
    // collaborator cache that the rest read, where resolving in parallel would
    // send every reference through its own full collaborator fetch.
    for (const ref of refs) {
        const dedupeKey = ref.trim().toLowerCase()
        if (seenRefs.has(dedupeKey)) continue
        seenRefs.add(dedupeKey)

        let user: ResolvedUser | null
        try {
            user = await userResolver.resolveUser(client, ref)
        } catch (error) {
            if (!(error instanceof AmbiguousUserError)) throw error
            ambiguous.push(error.message)
            continue
        }
        if (!user) {
            unresolved.push(ref)
            continue
        }
        if (seenUserIds.has(user.userId)) continue
        seenUserIds.add(user.userId)
        resolved.push(user)
    }

    if (unresolved.length > 0 || ambiguous.length > 0) {
        const problems = [...ambiguous]
        if (unresolved.length > 0) {
            const names = unresolved.map((ref) => `"${ref}"`).join(', ')
            problems.unshift(
                `Could not find user(s): ${names}. Make sure they are collaborators on a shared project.`,
            )
        }
        // An ambiguous reference's candidates must reach the caller in full.
        const ErrorType = ambiguous.length > 0 ? AmbiguousUserError : Error
        throw new ErrorType(problems.join(' '))
    }

    return resolved
}
