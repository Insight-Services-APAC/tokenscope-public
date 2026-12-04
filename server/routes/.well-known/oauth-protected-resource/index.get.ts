import { defineEventHandler } from 'h3'
import { handleProtectedResourceMetadata } from './handler'

export default defineEventHandler((event) => handleProtectedResourceMetadata(event))
