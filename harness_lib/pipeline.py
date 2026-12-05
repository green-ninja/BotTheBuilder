"""The shape of the pipeline: its stages, and where a ticket goes from a stage that is satisfied or is not.

The rules for that are in public/pipeline.js and nowhere else. The board works the shape out and sends it with the
pipeline (GET /api/agent/pipeline, "shape"); this module keeps what was sent and answers from it. The functions take
`steps` because their callers have them at hand; the answer comes from the shape, which belongs to those steps.
"""

SHAPE = {"stages": [], "exits": []}  # as the board sent it; filled in place by use()


def use(shape):
    """Takes the shape the board sent with the pipeline: "stages" (the step indexes of each stage) and "exits" (for each stage "done": a stage number or "end", and "back": a stage number or -1)."""
    SHAPE["stages"] = [list(stage) for stage in shape["stages"]]
    SHAPE["exits"] = [dict(exit) for exit in shape["exits"]]


def stages_of(steps):
    """The stages of the pipeline, in order: for each the indexes of its steps."""
    return SHAPE["stages"]


def stage_of(steps, index):
    """The number of the stage that holds step `index`, or -1."""
    for number, stage in enumerate(stages_of(steps)):
        if index in stage:
            return number
    return -1


def stage_exits(steps, number):
    """Where a ticket goes from stage `number`: (the stage it moves on to when satisfied, or "end"; the stage it goes to when not satisfied, or -1)."""
    exits = SHAPE["exits"][number]
    return exits["done"], exits["back"]


def send_back_target(steps, index):
    """The step (the first of its stage) a ticket goes to when step `index` is not satisfied, or -1."""
    number = stage_of(steps, index)
    if number < 0:
        return -1
    back = stage_exits(steps, number)[1]
    return -1 if back < 0 else stages_of(steps)[back][0]
