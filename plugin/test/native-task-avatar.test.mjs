import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const source = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
const sessionProject = source.slice(source.indexOf('\t\tfunction SessionProject({ sessionId }) {'), source.indexOf('\t\tfunction TaskTab({ sessionId }) {'))
const avatar = source.slice(source.indexOf('\t\tfunction Avatar({ author, size = "md", presence, project, title }) {'), source.indexOf('\t\t/** The model after the agent\'s name'))

test('the native task conversation header renders the real assignee avatar from the member running route', () => {
  assert.ok(sessionProject.length > 0 && avatar.length > 0, 'native task header and existing Avatar component are present')
  assert.ok(sessionProject.includes('const assignee = project && project.members && thread ? project.members.find(m => m.id === thread.assignee) || null : null;'), 'the header resolves the task assignee from the project member projection')
  assert.ok(sessionProject.includes('!sub && thread && assignee ? h(Avatar, { author: assignee, project, size: "xs" }) : null'), 'the native header mounts the existing Avatar, without a task-config title override')
  const avatarCall = sessionProject.slice(sessionProject.indexOf('h(Avatar,'));
  assert.ok(avatarCall.startsWith('h(Avatar, { author: assignee, project, size: "xs" })'), 'no task-config title override is passed to the avatar')
  assert.ok(!avatarCall.startsWith('h(Avatar, { author: assignee, project, size: "xs", title:'), 'the title stays derived from Avatar/member.model')
  assert.ok(avatar.includes('const info = modelInfo((member && member.model) || (author && author.model)), mira = faceRole === "memory";'), 'Avatar reads the measured member.model')
  assert.ok(avatar.includes('title: title || `${(author && author.name) || ""}，${info.model || "默认模型"}${info.effort ? ` · 推理强度 ${info.effort}` : ""}`'), 'default title names the member actual model id and effort')
  assert.ok(avatar.includes('className: "mp-av", "data-size": size'), 'the header uses the existing visible mp-av avatar component')
})
