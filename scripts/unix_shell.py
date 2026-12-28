"""The bash the script tests run in. On Windows it is Git for Windows' own: a plain bash can be WSL's
there. The one in usr\\bin leaves PATH as it is, so a test's stand-ins stay first on it."""
import os
import shutil

WINDOWS = os.name == 'nt'


def git_folder(git):
    """Git for Windows' own folder, from its git: in cmd or bin, or from inside Git Bash in mingw64\\bin."""
    above = os.path.dirname(os.path.dirname(git))
    return above if os.path.exists(os.path.join(above, 'bin', 'bash.exe')) else os.path.dirname(above)


GIT = git_folder(shutil.which('git')) if WINDOWS else ''
TOOLS = os.path.join(GIT, 'usr', 'bin') if WINDOWS else ''
BASH = os.path.join(TOOLS, 'bash.exe') if WINDOWS else shutil.which('bash')
# What a program on Windows needs of the environment to run at all.
SYSTEM = {k: os.environ[k] for k in ('SYSTEMROOT', 'TEMP', 'PATHEXT') if WINDOWS and k in os.environ}


def path(*first):
    """A PATH with these folders first."""
    return os.pathsep.join(filter(None, (*first, TOOLS, os.environ['PATH'])))


def spelled(name):
    """A path as a line of shell can hold it."""
    return name.replace('\\', '/')


def script(name, text):
    """Writes a script for this bash to run."""
    with open(name, 'w', encoding='utf-8', newline='\n') as f:
        f.write(text)
    os.chmod(name, 0o700)
