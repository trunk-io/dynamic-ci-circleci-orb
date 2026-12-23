export declare const PLAN_PATH: string;
export declare const USER_AGENT_PREFIX: string;
export declare const FOREIGN_WORKFLOW_ID: string;

export interface StubRequest {
  scenario: string;
  method: string | undefined;
  url: string | undefined;
  userAgent: string | null;
  authorization: boolean;
  body: any;
  problems: string[];
}

export interface Stub {
  url: string;
  requests: StubRequest[];
  close: () => Promise<void>;
}

export declare const problemsOf: (body: unknown) => string[];
export declare const planText: (
  body: unknown,
  options: { skip?: string[]; run?: string[]; workflowId?: string },
) => string;
export declare const startStub: (options: {
  port?: number;
  token: string;
  skip?: string[];
  run?: string[];
  log?: string;
}) => Promise<Stub>;
