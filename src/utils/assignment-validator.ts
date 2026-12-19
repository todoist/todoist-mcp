import { isPersonalProject, type Task, type TodoistApi } from '@todoist/sdk'
import {
    AmbiguousUserError,
    getRateLimitDetails,
    usableRetryAfter,
} from '../tool-execution-error.js'
import { type Project } from '../tool-helpers.js'
import { executeWithRetry } from './retry.js'
import { quote, type ResolvedUser, userResolver } from './user-resolver.js'

export const AssignmentErrorType = {
    USER_NOT_FOUND: 'USER_NOT_FOUND',
    USER_AMBIGUOUS: 'USER_AMBIGUOUS',
    USER_NOT_COLLABORATOR: 'USER_NOT_COLLABORATOR',
    PROJECT_NOT_SHARED: 'PROJECT_NOT_SHARED',
    TASK_NOT_ACCESSIBLE: 'TASK_NOT_ACCESSIBLE',
    PERMISSION_DENIED: 'PERMISSION_DENIED',
    PROJECT_NOT_FOUND: 'PROJECT_NOT_FOUND',
    TASK_NOT_FOUND: 'TASK_NOT_FOUND',
} as const

export type AssignmentErrorType = (typeof AssignmentErrorType)[keyof typeof AssignmentErrorType]

export type ValidationError = {
    type: AssignmentErrorType
    message: string
    suggestions?: string[]
}

export type ValidationResult = {
    isValid: boolean
    resolvedUser?: ResolvedUser
    error?: ValidationError
    taskId?: string
    projectId?: string
}

export type Assignment = {
    taskId?: string
    projectId: string
    responsibleUid: string
}

export type AssignmentLookups = {
    /**
     * Reads the target project. A batch passes its own lookup so a project it has
     * already read isn't fetched again for every task assigned in it.
     */
    lookUpProject?: (projectId: string) => Promise<Project>
}

/** The rate limit with the longer usable wait, so the model isn't told to resume too early. */
function longerRateLimit(current: unknown, next: unknown): unknown {
    if (current === undefined) return next
    return (usableRetryAfter(next) ?? -1) > (usableRetryAfter(current) ?? -1) ? next : current
}

/**
 * Reads each project at most once for a batch of assignments, retrying a passing
 * server failure so it doesn't fail every task in the project. Unlike
 * `createProjectLookup`, it skips the explanation of a missing project, which
 * the validator reports as denied either way.
 */
export function createAssignmentProjectLookup(
    client: TodoistApi,
): (id: string) => Promise<Project> {
    const projects = new Map<string, Promise<Project>>()
    // Once the API rate limits the batch, no project is read or retried again:
    // the call ends on that limit, and further requests would only extend it.
    let rateLimit: unknown
    const read = async (id: string) => {
        if (rateLimit !== undefined) throw rateLimit
        let project: Project
        try {
            project = await client.getProject(id)
        } catch (error) {
            if (getRateLimitDetails(error)) rateLimit = longerRateLimit(rateLimit, error)
            // A 503 that lands after the rate limit ends on it too, rather than backing off.
            throw rateLimit ?? error
        }
        // Nor does a read that succeeds after it go on to read collaborators.
        if (rateLimit !== undefined) throw rateLimit
        return project
    }
    return (id) => {
        if (rateLimit !== undefined) return Promise.reject(rateLimit)
        let project = projects.get(id)
        if (!project) {
            project = executeWithRetry(() => read(id))
            projects.set(id, project)
        }
        return project
    }
}

export class AssignmentValidator {
    /**
     * Validate a single assignment operation
     */
    async validateAssignment(
        client: TodoistApi,
        assignment: Assignment,
        { lookUpProject = (id) => client.getProject(id) }: AssignmentLookups = {},
    ): Promise<ValidationResult> {
        const { taskId, projectId, responsibleUid } = assignment
        const permissionDenied = (resolvedUser?: ResolvedUser): ValidationResult => ({
            isValid: false,
            taskId,
            projectId,
            resolvedUser,
            error: {
                type: AssignmentErrorType.PERMISSION_DENIED,
                message: 'Permission denied or API error occurred',
                suggestions: [
                    'Check your API permissions',
                    'Verify you have access to the project',
                    'Try again later if this is a temporary API issue',
                ],
            },
        })

        // Only a shared project has assignees, so settle that before resolving the
        // person, which can read the collaborators of every shared project.
        let targetProject: Project
        try {
            targetProject = await lookUpProject(projectId)
        } catch (error) {
            // A rate limit is no verdict on the project: it ends the call, so the model waits.
            if (getRateLimitDetails(error)) throw error
            return permissionDenied()
        }
        if (isPersonalProject(targetProject) && targetProject.inboxProject) {
            return {
                isValid: false,
                taskId,
                projectId,
                error: {
                    type: AssignmentErrorType.PROJECT_NOT_SHARED,
                    message:
                        'Tasks in the Inbox cannot have assignees: the Inbox cannot be shared. Move the task to a shared project first.',
                },
            }
        }
        if (!targetProject.isShared) {
            return {
                isValid: false,
                taskId,
                projectId,
                error: {
                    type: AssignmentErrorType.PROJECT_NOT_SHARED,
                    message: `Project ${quote(targetProject.name)} is not shared. Task assignments require a shared project with collaborators. Share the project with at least one other person to enable assignments.`,
                    suggestions: [
                        'Share the project with at least one collaborator to enable assignments',
                        'Use find-project-collaborators to check project sharing status',
                    ],
                },
            }
        }

        // The assignee has to be a collaborator on this project, so look there first.
        // The account-wide lookup reads the collaborators of every shared project, one
        // request each, which a large workspace can't afford on every assigned task.
        // It still settles anyone not found here, so a person on another project is
        // told apart from someone nobody knows.
        let resolvedUser: ResolvedUser | null
        try {
            resolvedUser =
                (await userResolver.resolveProjectCollaborator(
                    client,
                    projectId,
                    responsibleUid,
                )) ?? (await userResolver.resolveUser(client, responsibleUid))
        } catch (error) {
            if (!(error instanceof AmbiguousUserError)) throw error
            return {
                isValid: false,
                taskId,
                projectId,
                error: { type: AssignmentErrorType.USER_AMBIGUOUS, message: error.message },
            }
        }
        if (!resolvedUser) {
            return {
                isValid: false,
                taskId,
                projectId,
                error: {
                    type: AssignmentErrorType.USER_NOT_FOUND,
                    message: `User "${responsibleUid}" not found`,
                    suggestions: [
                        'Check the spelling of the user name or email',
                        'Ensure the user is a collaborator on at least one shared project',
                        "Try using the user's full email address",
                    ],
                },
            }
        }

        try {
            // Validate the user is a collaborator on this specific project
            const isCollaborator = await userResolver.validateProjectCollaborator(
                client,
                projectId,
                resolvedUser.userId,
            )

            if (!isCollaborator) {
                return {
                    isValid: false,
                    taskId,
                    projectId,
                    resolvedUser,
                    error: {
                        type: AssignmentErrorType.USER_NOT_COLLABORATOR,
                        message: `User ${quote(resolvedUser.displayName)} is not a collaborator on project ${quote(targetProject.name)}`,
                        suggestions: [
                            'Invite the user to collaborate on this project first',
                            'Check if the user has been removed from the project',
                            'Verify you have permission to see project collaborators',
                        ],
                    },
                }
            }

            // If taskId is provided, validate the task exists and is accessible
            if (taskId) {
                try {
                    await client.getTask(taskId)
                } catch (error) {
                    if (getRateLimitDetails(error)) throw error
                    return {
                        isValid: false,
                        taskId,
                        projectId,
                        resolvedUser,
                        error: {
                            type: AssignmentErrorType.TASK_NOT_FOUND,
                            message: `Task "${taskId}" not found or not accessible`,
                            suggestions: [
                                'Verify the task ID is correct',
                                'Check if the task has been deleted',
                                'Ensure you have access to the task',
                            ],
                        },
                    }
                }
            }

            return {
                isValid: true,
                taskId,
                projectId,
                resolvedUser,
            }
        } catch (error) {
            if (getRateLimitDetails(error)) throw error
            return permissionDenied(resolvedUser)
        }
    }

    /**
     * Validate multiple assignment operations in bulk
     */
    async validateBulkAssignment(
        client: TodoistApi,
        assignments: Assignment[],
    ): Promise<ValidationResult[]> {
        // Process assignments in parallel, reading each project once for the batch.
        const lookUpProject = createAssignmentProjectLookup(client)
        const settled = await Promise.allSettled(
            assignments.map((assignment) =>
                this.validateAssignment(client, assignment, { lookUpProject }),
            ),
        )
        // Every validation has settled, so the longest rate limit among them is known.
        const rejections = settled.flatMap((result) =>
            result.status === 'rejected' ? [result.reason] : [],
        )
        const rateLimit = rejections
            .filter((reason) => getRateLimitDetails(reason))
            .reduce<unknown>(longerRateLimit, undefined)
        if (rateLimit !== undefined) throw rateLimit
        if (rejections.length > 0) throw rejections[0]
        return settled.flatMap((result) => (result.status === 'fulfilled' ? [result.value] : []))
    }

    /**
     * Validate assignment for task creation (no taskId required)
     */
    async validateTaskCreationAssignment(
        client: TodoistApi,
        projectId: string,
        responsibleUid: string,
        lookups: AssignmentLookups = {},
    ): Promise<ValidationResult> {
        return this.validateAssignment(client, { projectId, responsibleUid }, lookups)
    }

    /**
     * Validate assignment for task update
     */
    async validateTaskUpdateAssignment(
        client: TodoistApi,
        taskId: string,
        responsibleUid: string | null,
        lookups: AssignmentLookups = {},
    ): Promise<ValidationResult> {
        // If responsibleUid is null, it's an unassignment - always valid
        if (responsibleUid === null) {
            return {
                isValid: true,
                taskId,
            }
        }

        // Get the task to find its project. Only this read is caught: a rate limit
        // from validating the assignment must reach the caller as one.
        let task: Task
        try {
            task = await client.getTask(taskId)
        } catch (error) {
            if (getRateLimitDetails(error)) throw error
            return {
                isValid: false,
                taskId,
                error: {
                    type: AssignmentErrorType.TASK_NOT_FOUND,
                    message: `Task "${taskId}" not found or not accessible`,
                    suggestions: [
                        'Verify the task ID is correct',
                        'Check if the task has been deleted',
                        'Ensure you have access to the task',
                    ],
                },
            }
        }
        return this.validateAssignment(
            client,
            { taskId, projectId: task.projectId, responsibleUid },
            lookups,
        )
    }

    /**
     * Get detailed assignment eligibility information for troubleshooting
     */
    async getAssignmentEligibility(
        client: TodoistApi,
        projectId: string,
        responsibleUid: string,
        taskIds?: string[],
    ): Promise<{
        canAssign: boolean
        projectInfo: {
            name: string
            isShared: boolean
            collaboratorCount: number
        }
        userInfo?: {
            resolvedName: string
            isCollaborator: boolean
        }
        taskInfo?: {
            accessibleTasks: number
            inaccessibleTasks: number
        }
        recommendations: string[]
    }> {
        const recommendations: string[] = []
        let canAssign = false

        // Get project information
        let project: Project
        try {
            project = await client.getProject(projectId)
        } catch {
            return {
                canAssign: false,
                projectInfo: {
                    name: 'Unknown',
                    isShared: false,
                    collaboratorCount: 0,
                },
                recommendations: ['Project not found or not accessible'],
            }
        }

        const collaborators = await userResolver.getProjectCollaborators(client, projectId)
        const projectInfo = {
            name: project.name,
            isShared: project.isShared,
            collaboratorCount: collaborators.length,
        }

        if (!project.isShared) {
            recommendations.push('Share this project to enable task assignments')
            return { canAssign: false, projectInfo, recommendations }
        }

        // Resolve user
        const resolvedUser = await userResolver.resolveUser(client, responsibleUid)
        if (!resolvedUser) {
            recommendations.push('User not found - check spelling or invite to a shared project')
            return { canAssign: false, projectInfo, recommendations }
        }

        const isCollaborator = collaborators.some((c) => c.id === resolvedUser.userId)
        const userInfo = {
            resolvedName: resolvedUser.displayName,
            isCollaborator,
        }

        if (!isCollaborator) {
            recommendations.push(
                `Invite ${resolvedUser.displayName} to collaborate on project "${project.name}"`,
            )
            return { canAssign: false, projectInfo, userInfo, recommendations }
        }

        // Check task accessibility if provided
        let taskInfo: { accessibleTasks: number; inaccessibleTasks: number } | undefined
        if (taskIds && taskIds.length > 0) {
            let accessible = 0
            let inaccessible = 0

            for (const taskId of taskIds) {
                try {
                    await client.getTask(taskId)
                    accessible++
                } catch {
                    inaccessible++
                }
            }

            taskInfo = { accessibleTasks: accessible, inaccessibleTasks: inaccessible }

            if (inaccessible > 0) {
                recommendations.push(`${inaccessible} task(s) are not accessible`)
            }
        }

        canAssign = true
        recommendations.push(`Ready to assign tasks to ${resolvedUser.displayName}`)

        return {
            canAssign,
            projectInfo,
            userInfo,
            taskInfo,
            recommendations,
        }
    }
}

// Export singleton instance
export const assignmentValidator = new AssignmentValidator()
