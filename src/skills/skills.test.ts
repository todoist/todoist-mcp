import { describeServedSkills } from '@todoist/mcp-core/testing'
import { describe, expect, it } from 'vitest'
import { getMcpServer } from '../mcp-server.js'
import { registeredSkills } from './skills.js'

describeServedSkills({
    createServer: () => getMcpServer({ token: 'test-token' }),
    skills: registeredSkills,
})

describe('Todoist skills', () => {
    // The contract above checks the server serves what `registeredSkills` holds, so a skill
    // dropped from that list would pass it.
    it('should register every Todoist skill', () => {
        expect(registeredSkills.map((skill) => skill.name).sort()).toEqual([
            'filter-queries',
            'plan-my-day',
            'productivity-review',
            'templates',
        ])
    })
})
