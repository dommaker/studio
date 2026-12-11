import { Router } from 'express';
import {
  planDirectionPayloadSchema,
  planRulingPayloadSchema,
  workUnitResponseSchema,
  wuIdParamsSchema,
} from '@dommaker/studio-contract';
import { defineRoute, HttpError } from '../../core/http.js';
import { getStore } from '../../core/store.js';
import { toWorkUnitWire } from '../workunit/index.js';
import { PlanDirectionError, submitPlanDirection, type PlanDirectionErrorCode } from './plan-direction.js';
import { PlanRulingError, submitPlanRuling, type PlanRulingErrorCode } from './plan-ruling.js';

const RULING_ERROR_STATUS: Record<PlanRulingErrorCode, 400 | 404 | 409> = {
  NOT_FOUND: 404,
  NOT_BLOCKED: 409,
  NO_PENDING_RULING: 409,
  INVALID_RULING: 400,
};

const DIRECTION_ERROR_STATUS: Record<PlanDirectionErrorCode, 400 | 404 | 409> = {
  NOT_FOUND: 404,
  NOT_BLOCKED: 409,
  NO_PENDING_DIRECTION: 409,
  INVALID_DIRECTION: 400,
};

/** PMO 裁决轮/方向锁定路由（挂在 /api/v1/workunits，鉴权姿态与原 WorkUnit 写路由一致）。 */
export const pmoPlanDecisionWriteRoutes = Router();

pmoPlanDecisionWriteRoutes.post('/:id/ruling', defineRoute(
  { params: wuIdParamsSchema, body: planRulingPayloadSchema, response: workUnitResponseSchema },
  async (_req, _res, input) => {
    try {
      return toWorkUnitWire(await submitPlanRuling(input.params.id, input.body.items, { fileStore: getStore() }));
    } catch (error) {
      if (error instanceof PlanRulingError) {
        throw new HttpError(RULING_ERROR_STATUS[error.code], error.code, error.message);
      }
      throw error;
    }
  },
));

pmoPlanDecisionWriteRoutes.post('/:id/direction', defineRoute(
  { params: wuIdParamsSchema, body: planDirectionPayloadSchema, response: workUnitResponseSchema },
  async (_req, _res, input) => {
    try {
      return toWorkUnitWire(await submitPlanDirection(input.params.id, input.body, { fileStore: getStore() }));
    } catch (error) {
      if (error instanceof PlanDirectionError) {
        throw new HttpError(DIRECTION_ERROR_STATUS[error.code], error.code, error.message);
      }
      throw error;
    }
  },
));
