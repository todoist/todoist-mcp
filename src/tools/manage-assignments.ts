import type { Task } from '@todoist/sdk'
import { z } from 'zod'
import type { TodoistTool } from '../todoist-tool.js'
import { ErrorWithContext, getRateLimitDetails, usableRetryAfter } from '../tool-execution-error.js'
import {
    type Assignment,
    assignmentValidator,
    type ValidationResult,
} from '../utils/assignment-validator.js'
import { BatchLimits } from '../utils/constants.js'
import { ToolNames } from '../utils/tool-names.js'
import { userResolver } from '../utils/user-resolver.js'

// Maximum tasks per operation to prevent abuse and timeouts
const MAX_TASKS_PER_OPERATION = BatchLimits.BULK_ACTIONS_PER_OPERATION

const AssignmentOperationSchema = z.enum(['assign', 'unassign', 'reassign'])

const ArgsSchema = {
    operation: AssignmentOperationSchema.describe('The assignment operation to perform.'),
    taskIds: z
        .array(z.string())
        .min(1)
        .max(MAX_TASKS_PER_OPERATION)
        .describe(`The IDs of the tasks to operate on (max ${MAX_TASKS_PER_OPERATION}).`),
    responsibleUser: z
        .string()
        .optional()
        .describe(
            'The user to assign tasks to. Can be "me" (assigns to current user), a user ID, name, or email. Required for assign and reassign operations.',
        ),
    fromAssigneeUser: z
        .string()
        .optional()
        .describe(
            'For reassign operations: the current assignee to reassign from. Can be user ID, name, or email. Optional - if not provided, reassigns from any current assignee.',
        ),
    dryRun: z
        .boolean()
        .optional()
        .default(false)
        .describe('If true, validates operations without executing them.'),
}

export type OperationResult = {
    taskId: string
    success: boolean
    error?: string
    originalAssigneeId?: string
    newAssigneeId?: string
}

const OutputSchema = {
    operation: AssignmentOperationSchema.describe('Requested assignment change.'),
    results: z
        .array(
            z.object({
                taskId: z.string().describe('The ID of the task.'),
                success: z.boolean().describe('Whether the operation was successful.'),
                error: z.string().optional().describe('Error message if the operation failed.'),
                originalAssigneeId: z
                    .string()
                    .optional()
                    .describe('The original assignee ID before the operation.'),
                newAssigneeId: z
                    .string()
                    .optional()
                    .describe('The new assignee ID after the operation.'),
            }),
        )
        .describe('Results of the assignment operations.'),
    totalRequested: z
        .number()
        .int()
        .nonnegative()
        .describe('Requested task count, including fromAssigneeUser skips omitted from results.'),
    successful: z
        .number()
        .int()
        .nonnegative()
        .describe('Tasks that succeeded or passed the preview.'),
    failed: z.number().int().nonnegative().describe('Tasks that failed.'),
    dryRun: z.boolean().describe('True for a preview with no changes.'),
}

const manageAssignments = {
    name: ToolNames.MANAGE_ASSIGNMENTS,
    description: `Assign, unassign or reassign up to ${MAX_TASKS_PER_OPERATION} tasks at once. Assigning notifies the new assignee. Each task is updated independently, so one failure does not undo the others; failures are reported per task. Use dryRun to check the changes first.`,
    parameters: ArgsSchema,
    outputSchema: OutputSchema,
    // Open world: assigning a task notifies the new assignee.
    annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
    },
    async execute(args, client) {
        const { operation, taskIds, responsibleUser, fromAssigneeUser, dryRun } = args
        // When every operation fails, a rate limit among them leads the error, so the model is
        // told to stop, and the per-task failures follow it.
        // The one with the longest delay, so the model isn't told to resume too early.
        let rateLimited: unknown
        const noteRateLimit = (error: unknown) => {
            if (!getRateLimitDetails(error)) return
            const delay = usableRetryAfter(error) ?? -1
            if (rateLimited === undefined || delay > (usableRetryAfter(rateLimited) ?? -1)) {
                rateLimited = error
            }
        }
        const allFailed = (message: string) =>
            rateLimited === undefined
                ? new Error(message)
                : new ErrorWithContext(rateLimited, message)

        // Validate required parameters based on operation
        if ((operation === 'assign' || operation === 'reassign') && !responsibleUser) {
            throw new Error(`${operation} operation requires responsibleUser parameter`)
        }

        // Fetch all tasks first to validate they exist and get project information
        const tasks = await Promise.allSettled(
            taskIds.map(async (taskId) => {
                try {
                    return await client.getTask(taskId)
                } catch (error) {
                    if (getRateLimitDetails(error)) {
                        noteRateLimit(error)
                        throw error
                    }
                    throw new Error(`Task ${taskId} not found or not accessible`)
                }
            }),
        )

        const validTasks: Task[] = []
        const taskErrors: OperationResult[] = []

        for (let i = 0; i < tasks.length; i++) {
            const result = tasks[i]
            if (result && result.status === 'fulfilled') {
                validTasks.push(result.value)
            } else if (result && result.status === 'rejected') {
                taskErrors.push({
                    taskId: taskIds[i] || 'invalid-task-id',
                    success: false,
                    error: result.reason?.message || 'Task not accessible',
                })
            } else {
                taskErrors.push({
                    taskId: taskIds[i] || 'invalid-task-id',
                    success: false,
                    error: 'Task not accessible',
                })
            }
        }

        if (validTasks.length === 0) {
            const details = taskErrors.map((r) => `"${r.taskId}": ${r.error}`).join('; ')
            throw allFailed(`All ${taskErrors.length} task(s) failed: ${details}`)
        }

        // Pre-resolve fromAssigneeUser once for reassign operations
        let resolvedFromUserId: string | undefined
        if (operation === 'reassign' && fromAssigneeUser) {
            const fromUser = await userResolver.resolveUser(client, fromAssigneeUser)
            resolvedFromUserId = fromUser?.userId || fromAssigneeUser
        }

        // Build assignments for validation
        const assignments: Assignment[] = []
        for (const task of validTasks) {
            // For reassign operations, check if we need to filter by current assignee
            if (operation === 'reassign' && resolvedFromUserId) {
                // Skip tasks not assigned to the specified user
                if (task.responsibleUid !== resolvedFromUserId) {
                    continue
                }
            }

            assignments.push({
                taskId: task.id,
                projectId: task.projectId,
                responsibleUid: responsibleUser || '', // Will be validated appropriately
            })
        }

        // Handle unassign operations (no validation needed for unassignment)
        if (operation === 'unassign') {
            if (dryRun) {
                const results: OperationResult[] = validTasks.map((task) => ({
                    taskId: task.id,
                    success: true,
                    originalAssigneeId: task.responsibleUid ?? undefined,
                    newAssigneeId: undefined,
                }))

                return {
                    structuredContent: {
                        operation,
                        results,
                        totalRequested: taskIds.length,
                        successful: results.length,
                        failed: taskErrors.length,
                        dryRun: true,
                    },
                }
            }

            // Execute unassign operations
            const unassignPromises = validTasks.map(async (task): Promise<OperationResult> => {
                try {
                    await client.updateTask(task.id, { assigneeId: null })
                    return {
                        taskId: task.id,
                        success: true,
                        originalAssigneeId: task.responsibleUid ?? undefined,
                        newAssigneeId: undefined,
                    }
                } catch (error) {
                    noteRateLimit(error)
                    return {
                        taskId: task.id,
                        success: false,
                        error: error instanceof Error ? error.message : 'Update failed',
                        originalAssigneeId: task.responsibleUid ?? undefined,
                    }
                }
            })

            const unassignResults = await Promise.all(unassignPromises)
            const allResults = [...unassignResults, ...taskErrors]

            // If all operations failed, throw so MCP clients see isError: true
            // Guard against empty allResults (e.g. reassign filtered out all tasks via fromAssigneeUser)
            if (allResults.length > 0 && allResults.every((r) => !r.success)) {
                const details = allResults.map((r) => `"${r.taskId}": ${r.error}`).join('; ')
                throw allFailed(`All ${allResults.length} unassign operation(s) failed: ${details}`)
            }

            return {
                structuredContent: {
                    operation,
                    results: allResults,
                    totalRequested: taskIds.length,
                    successful: unassignResults.filter((r) => r.success).length,
                    failed: allResults.filter((r) => !r.success).length,
                    dryRun: false,
                },
            }
        }

        // Validate all assignments
        // A rate limit ends the call before any task changes; report the longest wait
        // the batch has met, task lookups included.
        const validationResults = await assignmentValidator
            .validateBulkAssignment(client, assignments)
            .catch((error: unknown) => {
                if (!getRateLimitDetails(error)) throw error
                noteRateLimit(error)
                throw rateLimited
            })

        // Process validation results
        const validAssignments: { assignment: Assignment; validation: ValidationResult }[] = []
        const validationErrors: OperationResult[] = []

        for (let i = 0; i < assignments.length; i++) {
            const assignment = assignments[i]
            const validation = validationResults[i]

            if (assignment && validation?.isValid) {
                validAssignments.push({ assignment, validation })
            } else if (assignment?.taskId) {
                validationErrors.push({
                    taskId: assignment.taskId,
                    success: false,
                    error: validation?.error?.message || 'Validation failed',
                })
            }
        }

        // Helper function to process assignments for both dry run and execution
        async function processAssignments(
            assignments: { assignment: Assignment; validation: ValidationResult }[],
            execute: boolean,
        ): Promise<OperationResult[]> {
            const filteredAssignments = assignments.filter(
                (item): item is { assignment: Assignment; validation: ValidationResult } =>
                    item.assignment != null && item.validation != null,
            )

            if (!execute) {
                // Dry run: just map to successful results
                return filteredAssignments.map(({ assignment, validation }) => {
                    const task = validTasks.find((t: Task) => t.id === assignment.taskId)
                    if (!assignment.taskId || !validation.resolvedUser?.userId) {
                        throw new Error(
                            'Invalid assignment or validation data - this should not happen',
                        )
                    }
                    return {
                        taskId: assignment.taskId,
                        success: true,
                        originalAssigneeId: task?.responsibleUid ?? undefined,
                        newAssigneeId: validation.resolvedUser.userId,
                    }
                })
            }

            // Execute: perform actual updates
            const executePromises = filteredAssignments.map(
                async ({ assignment, validation }): Promise<OperationResult> => {
                    const task = validTasks.find((t: Task) => t.id === assignment.taskId)

                    if (!assignment.taskId || !validation.resolvedUser?.userId) {
                        return {
                            taskId: assignment.taskId || 'unknown-task',
                            success: false,
                            error: 'Invalid assignment data - missing task ID or resolved user',
                            originalAssigneeId: task?.responsibleUid ?? undefined,
                        }
                    }

                    try {
                        await client.updateTask(assignment.taskId, {
                            assigneeId: validation.resolvedUser.userId,
                        })

                        return {
                            taskId: assignment.taskId,
                            success: true,
                            originalAssigneeId: task?.responsibleUid ?? undefined,
                            newAssigneeId: validation.resolvedUser.userId,
                        }
                    } catch (error) {
                        noteRateLimit(error)
                        return {
                            taskId: assignment.taskId,
                            success: false,
                            error: error instanceof Error ? error.message : 'Update failed',
                            originalAssigneeId: task?.responsibleUid ?? undefined,
                        }
                    }
                },
            )

            return Promise.all(executePromises)
        }

        // Handle assign/reassign operations - validate then execute
        const assignmentResults = await processAssignments(validAssignments, !dryRun)
        const allResults = [...assignmentResults, ...validationErrors, ...taskErrors]

        // If all operations failed, throw so MCP clients see isError: true
        // Guard against empty allResults (e.g. reassign filtered out all tasks via fromAssigneeUser)
        if (allResults.length > 0 && allResults.every((r) => !r.success)) {
            const details = allResults.map((r) => `"${r.taskId}": ${r.error}`).join('; ')
            throw allFailed(`All ${allResults.length} ${operation} operation(s) failed: ${details}`)
        }

        return {
            structuredContent: {
                operation,
                results: allResults,
                totalRequested: taskIds.length,
                successful: assignmentResults.filter((r) => r.success).length,
                failed: allResults.filter((r) => !r.success).length,
                dryRun,
            },
        }
    },
} satisfies TodoistTool<typeof ArgsSchema, typeof OutputSchema>

export { manageAssignments }
