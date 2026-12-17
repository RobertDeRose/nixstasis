# Design — {{ feature_name }}

## Metadata

- Feature slug: `{{ feature_slug }}`
- Design path: `website/docs/features/{{ feature_slug }}/design.md`
- Implemented record: `website/docs/features/{{ feature_slug }}/index.md`

## Feature Summary

## User Intent

Preserve concrete user wording, examples, expectations, constraints, and rejected directions that should shape
implementation.

## Goals

## Non-Goals

## User-Facing Behavior

## Requirements

### Functional Requirements

### Quality Requirements

### Compatibility and Migration Requirements

## Existing Context

Describe the current implementation, relevant documentation, related completed features, constraints, and established
patterns this design builds upon.

## Proposed Design

Explain the smallest complete design. Cover only the concerns that apply, such as boundaries, ownership, components,
data or state, control flow, interfaces, configuration, security, failure behavior, recovery, and observability.

## Architecture Consistency

### Existing Patterns Reused

### Invariants Preserved

### New Decisions Introduced

### Architecture Documentation Changes

## Operational Considerations

Describe usage, deployment, configuration, observability, maintenance, recovery, or support implications where
applicable.

## Documentation Impact

Name exact pages, not only sections. Mark whether each page exists or must be created. Every new durable page must be
registered in `website/sidebars.ts`.

| Documentation concern      | Exact page                                          | Create or update                   | Planned change                                                |
|----------------------------|-----------------------------------------------------|------------------------------------|---------------------------------------------------------------|
| Introduction               |                                                     |                                    |                                                               |
| Architecture               |                                                     |                                    |                                                               |
| Usage / Operations         |                                                     |                                    |                                                               |
| Development                |                                                     |                                    |                                                               |
| Reference                  |                                                     |                                    |                                                               |
| Navigation                 | `website/sidebars.ts`                               | Update if pages are added or moved |                                                               |
| Implemented Feature Record | `website/docs/features/{{ feature_slug }}/index.md` | Create                             | Describe delivered behavior and differences from this design. |

Remove non-applicable rows or mark them `Not applicable` with a brief reason.

## Validation Strategy

List commands, test layers, manual checks, migration checks, failure-injection checks, and acceptance evidence.

## Implementation Decomposition

Summarize the intended slices. Beads is authoritative for executable tasks, dependencies, ownership, status, and
evidence.

## Dependencies and Parallelism

## Rollout and Migration

## Risks and Tradeoffs

## Rejected Alternatives

## Open Questions

## Deferred Decisions

## Planning Record

### Questions Asked and Answers

### Assumptions

### Design Changes During Planning

### Source Material
